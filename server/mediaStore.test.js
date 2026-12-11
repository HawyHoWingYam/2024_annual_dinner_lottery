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
  buildVideoPlaylist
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
