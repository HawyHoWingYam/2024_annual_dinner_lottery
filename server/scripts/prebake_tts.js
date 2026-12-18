#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");
const { VOICE_PROFILES, SOUNDBOARD_PRESETS, RANKING_WORD_PATTERN,
  sanitizeNonTieredText, publicCaption } = require("../speechPlan");

const DEFAULT_VOICES = Object.freeze(["female_lively", "female_warm", "male_host"]);
const PRESETS = SOUNDBOARD_PRESETS.map(({ id, text }) => ({ id, text, clipKey: "soundboard_" + id }))
  .sort((a, b) => a.id.localeCompare(b.id, "en"));
const HELP = "Usage: node server/scripts/prebake_tts.js [--force] [--all-voices | --voices <csv>] " +
  "[--offline] [--dry-run] [--cache <dir>] [--concurrency <n>] [--timeout-ms <ms>] [--report <path>] [--help]";
const REMEDY = "Restore connectivity and rerun prebake without --offline or --dry-run, or copy a prepared cache.";

class OperatorError extends Error {}

function voices(ids) {
  if (!ids.length || ids.some(id => !Object.hasOwn(VOICE_PROFILES, id))) {
    throw new OperatorError("Unknown voice ID. Choose from " + Object.keys(VOICE_PROFILES).join(", "));
  }
  return [...new Set(ids)].sort();
}

function parseArgs(argv) {
  const opts = { force: false, allVoices: false, offline: false, dryRun: false, help: false,
    cacheDir: path.join(__dirname, "..", "data", "audio_cache"), concurrency: 4, timeoutMs: 12000 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    function value() {
      const v = argv[++i];
      if (!v?.trim() || v.startsWith("--")) throw new OperatorError("Missing value for " + flag);
      return v;
    }
    switch (flag) {
      case "--help": opts.help = true; break;
      case "--force": opts.force = true; break;
      case "--offline": opts.offline = true; break;
      case "--dry-run": opts.dryRun = true; break;
      case "--all-voices": opts.allVoices = true; break;
      case "--cache": opts.cacheDir = path.resolve(value()); break;
      case "--report": opts.report = path.resolve(value()); break;
      case "--voices": opts.voiceIds = voices(value().split(",").map(id => id.trim())); break;
      case "--concurrency":
      case "--timeout-ms": {
        const raw = value();
        if (!/^\d+$/.test(raw) || +raw < 1 || +raw > 2147483647) {
          throw new OperatorError(flag + " requires a positive integer up to 2147483647");
        }
        opts[flag === "--concurrency" ? "concurrency" : "timeoutMs"] = +raw;
        break;
      }
      default: throw new OperatorError("Unknown option. " + HELP);
    }
  }
  if (opts.allVoices && opts.voiceIds) throw new OperatorError("Choose either --all-voices or --voices");
  opts.voiceIds = voices(opts.allVoices ? Object.keys(VOICE_PROFILES) : opts.voiceIds || DEFAULT_VOICES);
  return opts;
}

function validateExternalTtsPreset(preset) {
  const fixed = PRESETS.find(p => p.id === preset?.id);
  if (!fixed || preset.text !== fixed.text || (Object.hasOwn(preset, "clipKey") && preset.clipKey !== fixed.clipKey)) {
    throw new OperatorError("Edge accepts only fixed soundboard presets. Custom text and PII are forbidden.");
  }
  const caption = publicCaption(fixed.text).trim();
  if (!caption || RANKING_WORD_PATTERN.test(caption) || sanitizeNonTieredText(caption) !== caption) {
    throw new OperatorError("ADR-0001 forbids empty or tiered soundboard captions.");
  }
  return { ...fixed };
}

function classifyOfflineError(err) {
  const seen = new Set();
  for (let e = err; e && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (/\b(ENOTFOUND|EAI_AGAIN|EAI_NONAME|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b|timed?\s*out|network|offline|getaddrinfo|DNS|\u96e2\u7dda/i
      .test([e.code, e.message ?? e].join(" "))) return true;
  }
  return false;
}

const locked = err => ["EPERM", "EBUSY", "EACCES"].includes(err?.code);
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetrySync(src, dst, { retries = 8, delayMs = 20, renameSync = fs.renameSync, sleepMs = sleepSync } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(src, dst);
    } catch (err) {
      if (!locked(err) || attempt >= retries) throw err;
      sleepMs(delayMs * (attempt + 1));
    }
  }
}

function writeFileAtomicSync(filePath, content, options = {}) {
  const tmp = filePath + ".tmp-" + randomUUID();
  const fd = fs.openSync(tmp, "wx");
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetrySync(tmp, filePath, options);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function runPrebake(options = {}, { tts = options.tts, log = console.log } = {}) {
  const opts = { ...parseArgs([]), ...options };
  const inspectOnly = opts.offline || opts.dryRun;
  if (!tts) {
    try {
      tts = require("../ttsService").createTtsService({ cacheDir: opts.cacheDir, offline: inspectOnly });
    } catch (err) {
      if (err.code !== "MODULE_NOT_FOUND") throw err;
      throw new OperatorError("Missing TTS dependency. Run npm --prefix server install before prebaking.");
    }
  }
  try {
    const voiceIds = voices(opts.allVoices ? Object.keys(VOICE_PROFILES) : opts.voiceIds);
    log("Zero-PII policy excludes dataset awards and prizes from external Edge TTS. Render them offline with " +
      "server/scripts/voice_pack.js and render_voice_gpu.py or render_voice.py.");
    const presets = PRESETS.map(validateExternalTtsPreset);
    const jobs = voiceIds.flatMap(voiceId => presets.map(({ clipKey, text }) => ({ voiceId, clipKey, text })));
    const pending = [];
    const cached = [];
    for (const job of jobs) {
      if ((!opts.force || inspectOnly) && await tts.resolveCachedClip({ ...job })) cached.push(job);
      else pending.push(job);
    }

    let cursor = 0;
    let offlineDetected = false;
    const done = new Set();
    async function worker() {
      while (!offlineDetected && cursor < pending.length) {
        const job = pending[cursor++];
        for (let attempt = 0; !offlineDetected; attempt++) {
          try {
            await tts.synthesizeToCache({ ...job, force: opts.force, timeoutMs: opts.timeoutMs });
            done.add(job);
            break;
          } catch (err) {
            if (locked(err) && attempt < 8) {
              await wait(20 * (attempt + 1));
              continue;
            }
            if (classifyOfflineError(err)) offlineDetected = true;
            break;
          }
        }
      }
    }
    if (!inspectOnly) {
      await Promise.all(Array.from({ length: Math.min(opts.concurrency, pending.length) }, worker));
    }
    const missing = pending.filter(job => !done.has(job));
    const key = ({ voiceId, clipKey }) => voiceId + "/" + clipKey;
    const failedCount = opts.dryRun && !opts.offline ? 0 : missing.length;
    const summary = { ok: failedCount === 0, voiceIds, totalJobs: jobs.length, cachedCount: cached.length,
      synthesizedCount: done.size, missingCount: missing.length, failedCount, offlineDetected,
      cached: cached.map(key), missing: missing.map(key) };
    if (inspectOnly) log("Cached: " + summary.cached.join(", ") + "\nMissing: " + summary.missing.join(", "));
    if (offlineDetected || (opts.offline && missing.length)) log("Offline: missing soundboard clips. " + REMEDY);
    else if (failedCount) log("Failed soundboard clips: " + summary.missing.join(", "));
    if (opts.report) writeFileAtomicSync(opts.report, JSON.stringify(summary, null, 2) + "\n");
    return summary;
  } finally {
    await tts.close?.();
  }
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) return console.log(HELP);
  const result = await runPrebake(opts);
  const { totalJobs, synthesizedCount, cachedCount, failedCount } = result;
  console.log(`total=${totalJobs}, synthesized=${synthesizedCount}, cached=${cachedCount}, failed=${failedCount}`);
  if (!result.ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(err => {
    console.error("[prebake-tts]", err instanceof OperatorError ? err.message :
      "Prebake failed. Check the TTS installation, cache and report permissions.");
    process.exitCode = 1;
  });
}

module.exports = { DEFAULT_VOICES, parseArgs, validateExternalTtsPreset, classifyOfflineError,
  renameWithRetrySync, writeFileAtomicSync, runPrebake, main };
