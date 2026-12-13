"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {parseAwardsCsv, parsePrizesCsv} = require("./csvData");
const {digest, computeClipHash, selectRole, scriptHash, DEFAULT_PERSONALITY, DEFAULT_EMOTION, splitMultilingualSegments} = require("./speechPlan");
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
  const publicOnly = options["public-only"];
  if (publicOnly && (!fixture || !beats || options.data || cache)) {
    throw new Error("純公開對白請只用 --fixture --edge-beats，不要指定演出資料或快取。");
  }
  const roles = pilot ? roleChoices({}) : roleChoices(options);
  const data = loadShow(options);
  if (publicOnly) data.awardsSections[0].winners = [];
  const jobs = prepareJobs(data, {
    version, model, roles, channel: edge ? "edge" : "roles",
    style: beats ? "edge-beats" : pilot || options.original ? "original" : "expressive"
  });
  if (pilot) {
    jobs.pilot = true;
    jobs.entries = jobs.entries.filter(row => PILOT.has(row.key));
  }
  jobs.fixture = Boolean(fixture);
  if (publicOnly) jobs.publicOnly = true;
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

function checkSource(jobs, options) {
  if (jobs.pilot) return false;
  if (jobs.fixture && options.data) throw new Error("試音資料與正式名單不可混用。");
  if (!jobs.fixture && options.fixture) throw new Error("請指定原本的演出名單。");
  if (!jobs.fixture && !options.data) return false;
  const data = jobs.fixture ? loadShow({fixture:true}) : loadShow({data:options.data});
  if (jobs.publicOnly) data.awardsSections[0].winners = [];
  const expected = prepareJobs(data,jobs);
  const key = row => JSON.stringify([row.key,row.voiceId,row.personality,row.emotion]);
  const index = new Map(expected.entries.map(row=>[key(row),row]));
  const complete = jobs.entries.length === expected.entries.length && jobs.entries.every(row=>{
    const ref = index.get(key(row));
    index.delete(key(row));
    return ref && Object.keys(ref).every(k=>row[k] === ref[k]);
  });
  if (!complete || expected.planHash !== jobs.planHash || jobs.roles.length !== expected.roles.length) {
    throw new Error("原始稿、名單、角色或讀音已變更，請重新準備工作及核對。");
  }
  return true;
}

// A single short utterance may serve multiple cues. Preserve each original
// display script for the reviewer, while preventing unrelated takes from merging.
function usages(entries) {
  const uses = new Map();
  for (const [number,row] of entries.entries()) {
    const group = uses.get(row.takeId) || [];
    const first = group[0]?.row;
    if (scriptHash(row.text,row.pronunciation) !== row.scriptHash ||
      (first && ["category","voiceId","personality","emotion","spokenText","instruction","motionPreset"]
        .some(key => first[key] !== row[key]))) throw new Error("稿件或共用錄音標記不符。");
    group.push({row,number:number+1});
    uses.set(row.takeId,group);
  }
  return uses;
}

function coverage(options) {
  const jobs = readJson(path.join(options.work,"jobs.json"));
  const checked = checkSource(jobs,options);
  const shared = usages(jobs.entries);
  const states = new Map();
  const missing = [];
  const receipt = options.review ? readJson(options.review) : {};
  const approved = new Set(receipt.approved || []);
  const flags = new Set((receipt.flags || []).map(f=>f.token));
  for (const row of uniqueTakes(jobs.entries)) {
    try {
      const {token} = readTake(options.work,row);
      states.set(row.takeId, flags.has(token) ? "flagged" : approved.has(token) ? "approved" : "pending");
    } catch {
      states.set(row.takeId,"unavailable");
      missing.push(row.takeId);
    }
  }
  const targets = options.voices || options.personalities || options.emotions ? roleChoices(options) : jobs.roles;
  const edge = jobs.channel === "edge";
  const roles = targets.map(role=>{
    const matches = row => row.voiceId === role.voiceId &&
      (edge || (row.personality === role.personality && row.emotion === role.emotion));
    const prepared = jobs.roles.some(matches);
    const entries = prepared ? jobs.entries.filter(row=>matches(row) ||
      (row.category === "award-winner" && row.voiceId === role.voiceId)) : [];
    const counts = {unavailable:0,pending:0,approved:0,flagged:0};
    for (const id of new Set(entries.map(row=>row.takeId))) counts[states.get(id)]++;
    return {...role, prepared, cues:entries.length, readyForReview:prepared && entries.length>0 && counts.unavailable===0, ...counts};
  });
  return {version:jobs.version,sourceChecked:checked,channel:jobs.channel,roles,
    totalCues:jobs.entries.length,uniqueTakes:states.size,sharedTakes:[...shared.values()].filter(g=>g.length>1).length,
    unavailableTakeIds:missing};
}

function requirePrivateOutput(work, destination) {
  const root = fs.realpathSync(path.resolve(__dirname, "..", "artifacts"));
  const folder = fs.realpathSync(work);
  const relative = path.relative(root, folder);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative) ||
      path.relative(folder,fs.realpathSync(path.dirname(destination))) !== "" ||
      path.extname(destination).toLowerCase() !== ".html") {
    throw new Error("內嵌核音頁只可放在本機 artifacts 下的原工作資料夾。");
  }
}

function review(options) {
  const {work, out, "public-preview":preview = false, "inline-local":inline = false} = options;
  const jobs = readJson(path.join(work, "jobs.json"));
  if (jobs.publicOnly && !preview) throw new Error("純公開對白只支援 --public-preview，不提供核准功能。");
  if (preview && (!jobs.fixture || jobs.style !== "edge-beats")) throw new Error("公開試聽只適用於示範節拍版。");
  const checked = checkSource(jobs,options);
  const references = usages(jobs.entries);
  const relativePreview = preview && (jobs.publicOnly || jobs.roles.length>4);
  const destination = out || path.join(work,"review.html");
  if (relativePreview && path.resolve(path.dirname(destination)) !== path.resolve(work)) {
    throw new Error("多組對照頁要與 takes 放在同一工作資料夾。");
  }
  if (inline) {
    if (preview || jobs.pilot) throw new Error("內嵌核音頁不可與公開頁混用。");
    requirePrivateOutput(work,destination);
  }
  const cards = [];
  const metricsFile = path.join(work, "metrics.json");
  const metrics = fs.existsSync(metricsFile) ? readJson(metricsFile) : [];
  const byTake = new Map(metrics.map(m => [m.takeId, m]));
  for (const row of uniqueTakes(jobs.entries)) {
    if (preview && row.category === "award-winner") continue;
    const trials = (jobs.pilot ? [true, false] : [false]).map(baseline => {
      const {bytes, metadata, token, relative} = readTake(work, row, baseline, jobs.pilot);
      const matched = metrics?.find(m => m.voiceId === row.voiceId && m.cue === row.key)?.[baseline ? "baseline" : "trial"];
      if (jobs.pilot && metrics.length && (!matched || matched.sha256 !== metadata.sha256)) throw new Error("試聽音檔與響度報告不符。");
      const measured = byTake.get(row.takeId);
      const verified = measured && measured.sha256 === metadata.sha256;
      return {
        file: relative, baseline, ...metadata, token,
        audio: jobs.pilot || (preview && !relativePreview) || inline ? bytes.toString("base64") : undefined,
        lufs: matched?.lufs ?? (verified ? measured.lufs : undefined),
        adjustment: verified ? measured.localAdaptation : undefined
      };
    });
    cards.push({
      key: row.key, category: row.category, takeId: row.takeId,
      uses: preview || jobs.pilot ? [] : references.get(row.takeId).map(({row,number})=>({number,text:row.text})),
      voice: row.voiceId, personality: row.personality, emotion: row.emotion,
      text: preview ? row.spokenText : row.text, spoken: row.spokenText, trials
    });
  }
  const html = relativePreview ? require("./publicVoiceComparison")(cards)
    : jobs.pilot || preview ? require("./voiceReview")(cards, Boolean(jobs.pilot), preview)
    : require("./localVoiceReview")(cards, {
      inline, checked, roles:jobs.roles, version:jobs.version, channel:jobs.channel,
      session:digest(JSON.stringify([jobs.version,jobs.channel,jobs.model,jobs.planHash]))
    });
  fs.writeFileSync(destination, html, {flag: "wx"});
  return {cards: cards.length, pilot: Boolean(jobs.pilot)};
}

async function build(options) {
  const {out, work, review: receipt} = options;
  const jobs = readJson(path.join(work, "jobs.json"));
  if (jobs.pilot || jobs.publicOnly || Boolean(jobs.fixture) !== Boolean(options.fixture)) {
    throw new Error("試音工作不能製作正式音庫。");
  }
  const data = loadShow(options);
  const record = readJson(receipt);
  const approvals = new Set(record.approved);
  if (Array.isArray(record.flags)) {
    for (const issue of record.flags) approvals.delete(issue.token);
  }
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

module.exports = { loadShow, roleChoices, prepare, review, coverage, build, readTake, uniqueTakes };
