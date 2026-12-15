const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  sanitizeVideoFilename,
  scanVideoFiles,
  loadMediaConfig,
  saveMediaConfigAtomic,
  buildVideoPlaylist,
  createVideoPlaylistCache
} = require("./mediaStore");

test("sanitizeVideoFilename preserves Chinese filenames and rejects traversal or unsupported extensions", () => {
  assert.deepEqual(sanitizeVideoFilename("01_%E9%96%8B%E5%A0%B4%E5%BD%B1%E7%89%87.mp4"), {
    ok: true,
    filename: "01_開場影片.mp4"
  });
  assert.deepEqual(sanitizeVideoFilename("C:\\fakepath\\award_readout.WEBM"), {
    ok: true,
    filename: "award_readout.webm"
  });

  assert.equal(sanitizeVideoFilename("../secret.mp4").ok, false);
  assert.equal(sanitizeVideoFilename("movie.exe").ok, false);
  assert.equal(sanitizeVideoFilename(".mp4").ok, false);
  assert.equal(sanitizeVideoFilename("").ok, false);
});

test("mediaStore merges disk video files with saved order and defaults", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-store-test-"));
  const videosDir = path.join(tmpDir, "videos");
  const cacheDir = path.join(tmpDir, "cache");
  fs.mkdirSync(videosDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  try {
    fs.writeFileSync(path.join(videosDir, "01_opening.mp4"), Buffer.from("mp4-data-1"));
    fs.writeFileSync(path.join(videosDir, "02_awards.webm"), Buffer.from("webm-data-2"));
    fs.writeFileSync(path.join(videosDir, "ignore.txt"), "not a video");

    const scanned = scanVideoFiles(videosDir);
    assert.deepEqual(
      scanned.map(f => f.filename),
      ["01_opening.mp4", "02_awards.webm"]
    );

    saveMediaConfigAtomic(cacheDir, {
      items: [
        {
          filename: "02_awards.webm",
          title: "頒獎唸名影片",
          defaultMode: "corner",
          defaultLoop: false,
          defaultEndBehavior: "hold-frame"
        },
        {
          filename: "deleted_video.mp4",
          title: "已刪除影片",
          defaultMode: "fullscreen",
          defaultLoop: true
        }
      ]
    });

    const loadedConfig = loadMediaConfig(cacheDir);
    const playlist = buildVideoPlaylist(videosDir, loadedConfig);
    assert.equal(playlist.length, 2);
    assert.equal(playlist[0].filename, "02_awards.webm");
    assert.equal(playlist[0].title, "頒獎唸名影片");
    assert.equal(playlist[0].defaultMode, "corner");
    assert.equal(playlist[0].defaultEndBehavior, "hold-frame");
    assert.equal(playlist[1].filename, "01_opening.mp4");
    assert.equal(playlist[1].defaultMode, "fullscreen");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createVideoPlaylistCache memoizes disk scans, supports explicit invalidation and bounded rescan fallback", () => {
  let clock = 1000;
  let diskSnapshot = [
    { filename: "01_open.mp4", sizeBytes: 100, mtimeMs: 1000 }
  ];
  const cache = createVideoPlaylistCache({
    videosDir: "/virtual/videos",
    maxAgeMs: 15000,
    now: () => clock,
    scan: () => diskSnapshot
  });

  const cfgA = { items: [{ filename: "01_open.mp4", title: "開場", defaultMode: "fullscreen" }] };
  const p1 = cache.get(cfgA);
  const p2 = cache.get(cfgA);
  assert.strictEqual(p1, p2);
  assert.equal(cache.getStats().scanCount, 1);

  // Config change rebuilds playlist from cached disk files without rescanning
  const cfgB = { items: [{ filename: "01_open.mp4", title: "開場改名", defaultMode: "corner" }] };
  const p3 = cache.get(cfgB);
  assert.equal(p3[0].title, "開場改名");
  assert.equal(p3[0].defaultMode, "corner");
  assert.equal(cache.getStats().scanCount, 1);

  // Explicit invalidation forces immediate rescan
  diskSnapshot = [
    { filename: "01_open.mp4", sizeBytes: 100, mtimeMs: 1000 },
    { filename: "02_next.webm", sizeBytes: 250, mtimeMs: 2000 }
  ];
  cache.invalidate();
  const p4 = cache.get(cfgB);
  assert.equal(p4.length, 2);
  assert.equal(cache.getStats().scanCount, 2);

  // Bounded TTL fallback rescans automatically after maxAgeMs
  diskSnapshot = [{ filename: "02_next.webm", sizeBytes: 250, mtimeMs: 2000 }];
  clock += 15000;
  const p5 = cache.get(cfgB);
  assert.deepEqual(p5.map(i => i.filename), ["02_next.webm"]);
  assert.equal(cache.getStats().scanCount, 3);
});
