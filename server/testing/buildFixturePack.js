"use strict";

// Testing only. A short synthetic 440 Hz sine burst with squared-sine envelope,
// encoded as 12 MPEG-2 Layer III frames at 24 kHz mono. No real voice recording.
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const {prepareJobs, createPackStore, reviewToken} = require("../audioPacks");
const {audioInfo, timedSegments} = require("../audioFormat");
const {digest} = require("../speechPlan");
const burst = Buffer.from(
  "//NExAAQkG14QN+0KyQQFBwKYCAA41MxDjhgYxKxPzFQNAMholU1rjjDLpWxNGUFIzMCYDAtD3MEAL4ZzmSlGNQmTBjxhJud" +
  "f+H43T2wDBVhhQSYiEGPCpm5IbYony1R//NExBARCF2YIN/6JYSwBDmM9k3pjBYjgZEOaMG8cNChnBBMIcyfGagwEZuKOY+m" +
  "UYeDyVAsKAoAwlCQKtCyGv6qMGhIwYHTCowMTFcyipDXFlMIDENDJnDZwxigUfMm//NExB4UaFmoAOf2KBDQ0+jVtCNNkJxT" +
  "FIw5owo4H3MGFBMj8rs41cMyAwaKGMCYKEm17P0/6////////b+n/20uaMgoqB0cHAycyGBGASBsJjlZFeYP+EwGKchjhzl3" +
  "//NExB8SsFnAAOf6JDYmjKhLx9sd5tyQRn4JJk2DgkXphaBIFBEhARgNN2/o/1f//R////7P0f+xepPcKAhgYuYodGcx5gUQ" +
  "PsYt4IdGBkgQJhGgY8aWb8/GUvBIB/1V//NExCcRWFnQAN/4JJtgjGcxGZCCRikGmFAYAAEkO/mfZ//////////t/SqRNole" +
  "EBDLhTgIDAvQI8xRMB2MGcAwTAahEsxZPxNMLFDHTKkMMDoMLEYRicLBIEgNK9Zj//NExDQNsFnYANf4JN97tmcsSUFLxGUW" +
  "duxgSgH6YnwIPmDagoRhBYfoa0Fw3GMOhZh0B+mkT8ZMI5icRGCgSsZyV1Orak5kOJVCiEfHEglsTAAQmwxisguMFSBnzDjA" +
  "//NExFANcFnYAM/4JIFOtx4gzNJATk6pIg00EkytCQxmAcmHYBBgFAESldLHv//6alshYGMFGzFjgzVvNy9DBIww8xnAqZMF" +
  "sA2DDuRYU+Lx8aM7vECzDFgTwwV8CRMD//NExG0PUFnMAN/6JAgE4/LU5yg2aUyJUwABd9J3f/9H///////vCAACBg/CRYCC" +
  "GVHmwVHtymCNAiRhnIrgYRuBhGCKDPxu/5gwYWAIlG2bmZQXBiM0mEB8YNEpgwJA//NExIISQFnAAN/0KGAiB7QKPv/////6" +
  "f9P/////9tUbgUOxPvIjkZ1YC1HT6c6npqgYhcCLRdKI0GZp78wqFgDarPGggcfHph1SRlgapjOqhnaghtgrJw31BxuwJy8f" +
  "//NExIwSyFnEXNf4JKZZjMY4CWeLxsErOeFQZ+ZdLqampqYFBUxBTUUzLjEwMKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq" +
  "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq//NExJMHiEoAYA54Bqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq" +
  "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq//NExMcOQG2IYNdyKaqqqqqqqqqqqqqq" +
  "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
  "base64"
);

async function buildFixturePack({
  cacheDir, awardsSections = [], prizes = [], version = "synthetic-1",
  voiceIds = ["female_lively", "male_host"], roles = voiceIds.map(voiceId=>({voiceId})), edgeOnly = true
}) {
  const cache = path.resolve(cacheDir);
  const temp = path.resolve(os.tmpdir());
  const relative = path.relative(temp, cache);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Fixture packs are restricted to isolated temporary directories.");
  }
  const target = path.join(cache, ".synthetic-testing");
  if (!fs.existsSync(target)) {
    if (fs.existsSync(cache) && fs.readdirSync(cache).length) throw new Error("Use an empty test cache.");
    fs.mkdirSync(cache, {recursive:true});
    fs.writeFileSync(target, "synthetic", {flag:"wx"});
  }
  const data = {awardsSections, prizes, edgeOnly, synthetic:true};
  const jobs = prepareJobs(data, {version, channel:edgeOnly ? "edge":"roles", model:"test-tone", roles});
  const bytes = Buffer.concat(Array(6).fill(burst));
  const {durationMs} = audioInfo(bytes,"mp3");
  const sha256 = digest(bytes);
  for (const entry of jobs.entries) {
    Object.assign(entry, {
      ext:"mp3", durationMs, sha256, segments:timedSegments(entry.spokenText,durationMs), timingSource:"estimated"
    });
    entry.approval = reviewToken(entry);
  }
  const source = fs.mkdtempSync(path.join(cache, ".tone-"));
  fs.mkdirSync(path.join(source, "audio"));
  fs.writeFileSync(path.join(source,"audio",sha256 + ".mp3"), bytes);
  fs.writeFileSync(path.join(source,"manifest.json"), JSON.stringify({...jobs,synthetic:true}));
  try {
    return await createPackStore(cache).importPack(source,data);
  } finally {
    if (path.dirname(source) === cache && path.basename(source).startsWith(".tone-")) {
      fs.rmSync(source, {recursive:true, force:true});
    }
  }
}

module.exports = buildFixturePack;
