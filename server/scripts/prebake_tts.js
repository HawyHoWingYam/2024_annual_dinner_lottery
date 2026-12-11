#!/usr/bin/env node
const path = require("path");
const csvData = require("../csvData");
const { createTtsService, VOICE_PROFILES } = require("../ttsService");

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const allVoices = args.includes("--all-voices");
  const dataDir = path.join(__dirname, "..", "data");
  const cacheDir = path.join(__dirname, "..", "data", "audio_cache");

  const dataset = csvData.loadDataFiles(dataDir);
  const awardsDataset = csvData.loadAwardsFile(dataDir);
  const tts = createTtsService({ cacheDir });

  const voiceIds = allVoices
    ? Object.keys(VOICE_PROFILES)
    : ["female_lively", "female_warm", "male_host"];

  console.log(`[prebake-tts] Pre-baking voices [${voiceIds.join(", ")}] into ${cacheDir}...`);
  const summary = await tts.prebakeDataset({
    voiceIds,
    awardsSections: awardsDataset.sections || [],
    prizes: dataset.prizes || [],
    concurrency: 4,
    force,
    timeoutMs: 12000
  });

  console.log(
    `[prebake-tts] Done: total=${summary.totalJobs}, synthesized=${summary.synthesizedCount}, cached=${summary.cachedCount}, failed=${summary.failedCount}`
  );
  if (!summary.ok) {
    console.error("[prebake-tts] Some clips failed:", summary.failures);
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error("[prebake-tts] Fatal error:", err);
  process.exit(1);
});
