"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {parseAwardsCsv, parsePrizesCsv} = require("./csvData");
const {digest, computeClipHash, selectRole, DEFAULT_PERSONALITY, DEFAULT_EMOTION, splitMultilingualSegments} = require("./speechPlan");
const {audioInfo, timedSegments, validateSegments, languageChunks} = require("./audioFormat");
const {stageFolder, audioFileName, prepareJobs, validateManifest, readBytes, reviewToken} = require("./audioPacks");

const ID = /^[0-9a-f]{64}$/;
const PILOT = new Set(["soundboard_countdown", "soundboard_congrats", "soundboard_bonus_hype"]);

function readJson(file) {
  return JSON.parse(readBytes(file, 64 * 1024 * 1024).toString("utf8"));
}

function loadShow({data, fixture, pilot}) {
  if ([data, fixture, pilot].filter(Boolean).length !== 1) {
    throw new Error("請指定其中一項 --data、--fixture 或 --pilot。");
  }
  if (pilot) return {};
  if (fixture) return {
    awardsSections: [{
      sectionId: "demo", title: "同行紀念獎", subtitle: "試音用",
      winners: [
        {winnerId: "test1", name: "測試甲", department: "示範部"},
        {winnerId: "test2", name: "測試乙", department: "Demo Team", pronunciation: "測試一"}
      ]
    }],
    prizes: [{prizeId: "test", itemName: "Demo Travel Set 豪華旅行套裝連一年延長保養服務"}]
  };
  // Voice production only needs awards and prizes. Never load participant lists.
  const prizes = parsePrizesCsv(fs.readFileSync(path.join(data, "prizes.csv"), "utf8"));
  const file = path.join(data, "awards.csv");
  const awards = fs.existsSync(file) ? parseAwardsCsv(fs.readFileSync(file, "utf8")) : {sections: [], errors: []};
  if (!prizes.rows.length || prizes.errors.length || awards.errors.length) {
    throw new Error("獎項或頒獎 CSV 未通過檢查。請先在管理台修正。");
  }
  return {prizes: prizes.rows, awardsSections: awards.sections};
}

function roleChoices({
  voices = "female_lively,male_host", personalities = DEFAULT_PERSONALITY, emotions = DEFAULT_EMOTION
}) {
  const roles = [];
  for (const voiceId of voices.split(",")) {
    for (const personality of personalities.split(",")) {
      for (const emotion of emotions.split(",")) {
        roles.push(selectRole({voiceId, personality, emotion}));
      }
    }
  }
  return roles;
}

function uniqueTakes(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new Error("工作表沒有台詞。");
  const unique = new Map();
  for (const entry of entries) {
    if (!ID.test(entry.takeId)) throw new Error("無效的錄音識別碼。");
    selectRole(entry);
    unique.set(entry.takeId, entry);
  }
  return [...unique.values()];
}

function edgeFile(cacheDir, entry) {
  if (!cacheDir) throw new Error("請用 --cache 指定本機 Edge 快取。");
  const file = path.join(cacheDir, entry.voiceId, computeClipHash(entry.voiceId, entry.spokenText) + ".mp3");
  if (!fs.existsSync(file)) return null;
  const audio = readBytes(file);
  audioInfo(audio, "mp3");
  return audio;
}

async function prepare(options) {
  const {out, version, model, edge, pilot, fixture, cache} = options;
  if (pilot && edge) throw new Error("試音需同時比較兩個方案，請移除 --edge。");
  const beats = options["edge-beats"];
  if (beats && (pilot || edge || options.original)) throw new Error("節拍版不可與其他模式混用。");
  const roles = pilot ? roleChoices({}) : roleChoices(options);
  const jobs = prepareJobs(loadShow(options), {
    version, model, roles, channel: edge ? "edge" : "roles",
    style: beats ? "edge-beats" : pilot || options.original ? "original" : "expressive"
  });
  if (pilot) {
    jobs.pilot = true;
    jobs.entries = jobs.entries.filter(row => PILOT.has(row.key));
  }
  jobs.fixture = Boolean(fixture);
  const unique = uniqueTakes(jobs.entries);
  return stageFolder(out, async dir => {
    const takes = path.join(dir, "takes");
    fs.mkdirSync(takes);
    if (pilot) fs.mkdirSync(path.join(dir, "baseline"));
    let copied = 0;
    for (const row of unique) {
      if (edge || pilot || (beats && row.category === "award-winner" && cache)) {
        const audio = edgeFile(cache, row);
        if (!audio && pilot) throw new Error("缺少試聽對照所需的本機預設句。");
        if (audio) {
          fs.writeFileSync(path.join(dir, pilot ? "baseline" : "takes", row.takeId + ".mp3"), audio, {flag:"wx"});
          copied++;
        }
      }
    }
    fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify(jobs), {flag: "wx"});
    // The offline renderer never needs the original spelling of corrected names.
    if (!edge && !beats) {
      const render = unique.map(({takeId, voiceId, instruction, spokenText}) => ({
        takeId, voiceId, instruction, text: splitMultilingualSegments(spokenText).map(p => p.text).join(" "),
        chunks: languageChunks(spokenText)
      }));
      fs.writeFileSync(path.join(dir, "render.json"), JSON.stringify(render, null, 2), {flag: "wx"});
    }
    return {version, entries: jobs.entries.length, takes: unique.length, copied,
      missing: unique.length - (edge || beats ? copied : 0)};
  });
}

function readTake(work, row, baseline = false, pilot = false) {
  const trial = pilot && fs.existsSync(path.join(work,"matched-trial")) ? "matched-trial" : "takes";
  const kind = baseline ? (fs.existsSync(path.join(work, "matched")) ? "matched" : "baseline") : trial;
  const dir = path.join(work, kind);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !ID.test(row.takeId)) {
    throw new Error("錄音路徑無效。");
  }
  const prefix = path.join(dir, row.takeId);
  const types = ["wav", "mp3"].filter(ext => fs.existsSync(prefix + "." + ext));
  if (types.length !== 1) throw new Error("每個編號須有且只有一個 WAV 或 MP3。欠缺或重複的編號 " + row.takeId);
  const [ext] = types;
  const bytes = readBytes(prefix + "." + ext);
  const {durationMs} = audioInfo(bytes, ext);
  const sha256 = digest(bytes);
  const sidecar = prefix + ".segments.json";
  let segments = timedSegments(row.spokenText, durationMs);
  let timingSource = "estimated";
  if (fs.existsSync(sidecar)) {
    const timing = readJson(sidecar);
    if (timing.sha256 !== sha256 || !["measured", "aligned"].includes(timing.timingSource)) {
      throw new Error("時間軸與錄音不符，請重新對齊。");
    }
    ({segments, timingSource} = timing);
  }
  segments = validateSegments(row.spokenText, segments, durationMs);
  const metadata = {sha256, ext, durationMs, timingSource, segments};
  const token = reviewToken({...row, ...metadata});
  return {bytes, metadata, token, relative: kind + "/" + row.takeId + "." + ext};
}

function review({work, out, "public-preview":preview = false}) {
  const jobs = readJson(path.join(work, "jobs.json"));
  if (preview && (!jobs.fixture || jobs.style !== "edge-beats")) throw new Error("公開試聽只適用於示範節拍版。");
  const cards = [];
  const metricsFile = path.join(work, "metrics.json");
  const metrics = jobs.pilot && fs.existsSync(metricsFile) ? readJson(metricsFile) : null;
  for (const row of uniqueTakes(jobs.entries)) {
    if (preview && row.category === "award-winner") continue;
    const trials = (jobs.pilot ? [true, false] : [false]).map(baseline => {
      const {bytes, metadata, token, relative} = readTake(work, row, baseline, jobs.pilot);
      const matched = metrics?.find(m => m.voiceId === row.voiceId && m.cue === row.key)?.[baseline ? "baseline" : "trial"];
      if (metrics && (!matched || matched.sha256 !== metadata.sha256)) throw new Error("試聽音檔與響度報告不符。");
      return {
        file: relative, baseline, ...metadata, token,
        audio: jobs.pilot || preview ? bytes.toString("base64") : undefined,
        lufs: matched?.lufs
      };
    });
    cards.push({
      key: row.key, voice: row.voiceId, personality: row.personality, emotion: row.emotion,
      text: preview ? row.spokenText : row.text, spoken: row.spokenText, trials
    });
  }
  const html = require("./voiceReview")(cards, Boolean(jobs.pilot), preview);
  fs.writeFileSync(out || path.join(work, "review.html"), html, {flag: "wx"});
  return {cards: cards.length, pilot: Boolean(jobs.pilot)};
}

async function build(options) {
  const {out, work, review: receipt} = options;
  const jobs = readJson(path.join(work, "jobs.json"));
  if (jobs.pilot || Boolean(jobs.fixture) !== Boolean(options.fixture)) {
    throw new Error("試音工作不能製作正式音庫。");
  }
  const data = loadShow(options);
  const approvals = new Set(readJson(receipt).approved);
  return stageFolder(out, async dir => {
    const audio = path.join(dir, "audio");
    fs.mkdirSync(audio);
    const files = new Set();
    const reviewed = new Map();
    for (const row of uniqueTakes(jobs.entries)) {
      const {bytes, metadata, token} = readTake(work, row);
      if (!approvals.has(token)) throw new Error("錄音或時間軸未核准，請重新試聽。");
      reviewed.set(row.takeId, {...metadata, approval: token});
      const file = audioFileName(metadata);
      if (!files.has(file)) fs.writeFileSync(path.join(audio, file), bytes, {flag:"wx"});
      files.add(file);
    }
    const manifest = {...jobs, entries: jobs.entries.map(e => ({...e, ...reviewed.get(e.takeId)}))};
    validateManifest(manifest, data);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest), {flag:"wx"});
    return {version: jobs.version, assets: files.size, entries: manifest.entries.length};
  });
}

module.exports = { loadShow, roleChoices, prepare, review, build, readTake, uniqueTakes };
