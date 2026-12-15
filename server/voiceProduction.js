"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {randomBytes} = require("node:crypto");
const {isDeepStrictEqual} = require("node:util");
const {parseAwardsCsv, parsePrizesCsv} = require("./csvData");
const {digest, computeClipHash, selectRole, scriptHash, DEFAULT_PERSONALITY, DEFAULT_EMOTION, splitMultilingualSegments} = require("./speechPlan");
const {audioInfo, timedSegments, validateSegments, languageChunks} = require("./audioFormat");
const {stageFolder, audioFileName, prepareJobs, validateManifest, readBytes, reviewToken, reviewScopes} = require("./audioPacks");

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

const RECOMMENDED_ROLE_PAIRS = Object.freeze([
  Object.freeze({ personality: "lively", emotion: "neutral" }),
  Object.freeze({ personality: "lively", emotion: "excited" }),
  Object.freeze({ personality: "lively", emotion: "tense" }),
  Object.freeze({ personality: "playful", emotion: "playful" })
]);

function parseRoleTuple(entry) {
  if (typeof entry === "string") {
    const parts = entry.split("/").map(s => s.trim());
    if (parts.length !== 3) throw new Error("角色矩陣字串須為 voiceId/personality/emotion 格式。");
    return selectRole({ voiceId: parts[0], personality: parts[1], emotion: parts[2] });
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("角色矩陣項目格式無效。");
  }
  return selectRole(entry);
}

function loadRoleMatrix(source) {
  const raw = typeof source === "string" ? readJson(source) : source;
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.roles) ? raw.roles : null;
  if (!list || !list.length || list.length > 105) {
    throw new Error("角色矩陣必須包含 1 至 105 個有效角色組合。");
  }
  const seen = new Set();
  const roles = [];
  for (const item of list) {
    const role = parseRoleTuple(item);
    const id = `${role.voiceId}/${role.personality}/${role.emotion}`;
    if (seen.has(id)) throw new Error("角色矩陣包含重複角色組合：" + id);
    seen.add(id);
    roles.push(role);
  }
  for (const { voiceId } of roles) {
    if (!seen.has(voiceId + "/lively/neutral")) {
      throw new Error("--role-matrix 每個聲線必須包含預設組合：" + voiceId + "/lively/neutral");
    }
  }
  return roles;
}

function roleChoices(options = {}) {
  const matrix = options["role-matrix"] ?? options.roleMatrix;
  if (matrix) {
    if (options.voices || options.personalities || options.emotions) {
      throw new Error("--role-matrix 不可與 --voices、--personalities 或 --emotions 同時使用。");
    }
    return loadRoleMatrix(matrix);
  }
  const {
    voices = "female_lively,male_host", personalities = DEFAULT_PERSONALITY, emotions = DEFAULT_EMOTION
  } = options;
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

function resolveStyle(options) {
  const explicit = options.style ? String(options.style).trim() : "";
  if (explicit && !["original", "expressive", "edge-beats", "colloquial"].includes(explicit)) {
    throw new Error("不支援的對白風格：" + explicit);
  }
  const beats = Boolean(options["edge-beats"]) || explicit === "edge-beats";
  if (explicit && options.original && explicit !== "original") {
    throw new Error("--style 與 --original 不可混用。");
  }
  if (explicit && options["edge-beats"] && explicit !== "edge-beats") {
    throw new Error("--style 與 --edge-beats 不可混用。");
  }
  if (beats && (options.pilot || options.edge || options.original)) {
    throw new Error("節拍版不可與其他模式混用。");
  }
  if (explicit === "colloquial" && (options.pilot || options.edge)) {
    throw new Error("--style colloquial 不可與 --edge 或 --pilot 混用。");
  }
  return {
    beats,
    style: explicit || (beats ? "edge-beats" : options.pilot || options.original ? "original" : "expressive")
  };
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

function renderRow({takeId, voiceId, personality, emotion, instruction, spokenText}) {
  return {takeId, voiceId, personality, emotion, instruction,
    text:splitMultilingualSegments(spokenText).map(p => p.text).join(" "), chunks:languageChunks(spokenText)};
}

async function prepare(options) {
  const {out, version, model, edge, pilot, fixture, cache} = options;
  if (pilot && edge) throw new Error("試音需同時比較兩個方案，請移除 --edge。");
  if (pilot && (options["role-matrix"] || options.roleMatrix)) {
    throw new Error("試音模式請使用預設聲線對照，不可指定 --role-matrix。");
  }
  const {beats, style} = resolveStyle(options);
  const publicOnly = options["public-only"];
  if (publicOnly && (!fixture || !beats || options.data || cache)) {
    throw new Error("純公開對白請只用 --fixture --edge-beats，不要指定演出資料或快取。");
  }
  const roles = pilot ? roleChoices({}) : roleChoices(options);
  const data = loadShow(options);
  if (publicOnly) data.awardsSections[0].winners = [];
  const jobs = prepareJobs(data, {
    version, model, roles, channel: edge ? "edge" : "roles", style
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
          if (!pilot) (jobs.origins ||= []).push({takeId:row.takeId, voiceId:row.voiceId, sha256:digest(audio)});
          copied++;
        }
      }
    }
    // The renderer only hashes jobs.json. Corrected names are spoken from render.json.
    if (!edge && !beats) {
      const render = JSON.stringify(unique.map(renderRow), null, 2);
      jobs.renderId = randomBytes(16).toString("hex");
      const origin = {format:"voice-render-1", renderId:jobs.renderId, model:jobs.model,
        jobsSha256:digest(JSON.stringify(jobs)), renderSha256:digest(render), batch:null};
      fs.writeFileSync(path.join(dir,"render-origin.json"),JSON.stringify(origin),{flag:"wx"});
      fs.writeFileSync(path.join(dir,"render.json"),render,{flag:"wx"});
    }
    fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify(jobs), {flag: "wx"});
    return {version, entries: jobs.entries.length, takes: unique.length, copied,
      missing: unique.length - (edge || beats ? copied : 0)};
  });
}

function issue(code, message) {
  return Object.assign(new Error(message), {issue:code});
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
  if (types.length !== 1) throw issue(types.length ? "duplicate-format" : "missing",
    "每個編號須有且只有一個 WAV 或 MP3。欠缺或重複的編號 " + row.takeId);
  const [ext] = types;
  const bytes = readBytes(prefix + "." + ext);
  const {durationMs, rate, channels} = audioInfo(bytes, ext);
  const sha256 = digest(bytes);
  const sidecar = prefix + ".segments.json";
  let segments = timedSegments(row.spokenText, durationMs);
  let timingSource = "estimated";
  try {
    if (fs.existsSync(sidecar)) {
      const timing = readJson(sidecar);
      if (timing.sha256 !== sha256 || !["measured", "aligned"].includes(timing.timingSource)) {
        throw new Error("時間軸與錄音不符");
      }
      ({segments, timingSource} = timing);
    }
    segments = validateSegments(row.spokenText, segments, durationMs);
  } catch {
    throw issue("timing","時間軸與錄音或原稿不符，請重新對齊。");
  }
  const metadata = {sha256, ext, durationMs, timingSource, segments};
  const token = reviewToken({...row, ...metadata});
  return {bytes, metadata, token, rate, channels, relative: kind + "/" + row.takeId + "." + ext};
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
    return ref && Object.keys(ref).every(k=>isDeepStrictEqual(row[k], ref[k]));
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
      (first && ["category","voiceId","personality","emotion","spokenText","instruction","motionPreset","choreography"]
        .some(key => !isDeepStrictEqual(first[key], row[key])))) throw new Error("稿件或共用錄音標記不符。");
    group.push({row,number:number+1});
    uses.set(row.takeId,group);
  }
  return uses;
}

// Only direct model workspaces use this ledger. A null batch still permits
// hand-supplied files with the usual unverified-source warning. Once rendering
// starts, every raw take needs a receipt, even across incremental --limit runs.
function renderOrigins(work, jobs, remember) {
  const file = path.join(work,"render-origin.json");
  const receipts = path.join(work,"render-receipts");
  const requireOrigin = ok => {
    if (!ok) throw new Error("整句製作來源與工作不符，請核對工作版本、發聲稿及參考聲線。");
  };
  if (!Object.hasOwn(jobs,"renderId")) {
    requireOrigin(!fs.existsSync(file) && !fs.existsSync(receipts));
    return null;
  }
  requireOrigin(jobs.channel==="roles" && jobs.style!=="edge-beats" && !jobs.candidate &&
    /^[a-f0-9]{32}$/.test(jobs.renderId) && fs.existsSync(file));
  const bytes = readBytes(file,32768);
  const origin = JSON.parse(bytes.toString("utf8"));
  const rows = uniqueTakes(jobs.entries).map(renderRow);
  requireOrigin(origin.format==="voice-render-1" && origin.renderId===jobs.renderId && origin.model===jobs.model &&
    origin.jobsSha256===digest(JSON.stringify(jobs)) &&
    origin.renderSha256===digest(JSON.stringify(rows,null,2)) &&
    origin.renderSha256===digest(readBytes(path.join(work,"render.json"),64*1024*1024)));
  const {batch} = origin;
  if (batch===null) {
    requireOrigin(!fs.existsSync(receipts));
    return null;
  }
  const anchors = path.join(work,"anchors");
  const voices = new Set(rows.map(row=>row.voiceId));
  const moodKey = row => row.voiceId+":"+row.emotion;
  const allowed = new Set([...voices,...rows.map(moodKey)]);
  requireOrigin(batch && Number.isSafeInteger(batch.seed) && typeof batch.splitLanguages==="boolean" &&
    ID.test(batch.configSha256) && batch.anchors &&
    [...voices].every(voice=>Object.hasOwn(batch.anchors,voice)) &&
    new Set(Object.values(batch.anchors)).size===Object.keys(batch.anchors).length);
  for (const dir of [anchors,receipts]) {
    const stat = fs.lstatSync(dir);
    requireOrigin(stat.isDirectory() && !stat.isSymbolicLink());
  }
  for (const key of Object.keys(batch.anchors)) {
    requireOrigin(allowed.has(key) && /^[a-z_]+(?::[a-z0-9_-]+)?$/.test(key));
    requireOrigin(batch.anchors[key]===digest(readBytes(path.join(anchors,key.replace(":",".")+".wav"))));
  }
  const batchSha256 = digest(bytes), invalid = new Map();
  invalid.requireMono24k = batch.sampleRate === 24000;
  for (const row of rows) {
    const receipt = path.join(receipts,row.takeId+".json");
    if (!fs.existsSync(receipt)) {
      invalid.set(row.takeId,"origin-missing");
      continue;
    }
    try {
      const r = JSON.parse(readBytes(receipt,4096).toString("utf8"));
      requireOrigin(r.format==="voice-take-1" && r.batchSha256===batchSha256 && r.takeId===row.takeId &&
        ID.test(r.sha256) && r.voiceId===row.voiceId && r.personality===row.personality && r.emotion===row.emotion &&
        r.textSha256===digest(row.text) && r.instructionSha256===digest(row.instruction) &&
        r.anchorSha256===(batch.anchors[moodKey(row)] ?? batch.anchors[row.voiceId]));
      remember(r);
    } catch {
      invalid.set(row.takeId,"origin-mismatch");
    }
  }
  return invalid;
}

// Metadata from the renderer and local cache copies is production-only. A
// replacement with a new digest needs a new review. A known different take
// (including an intact swapped audio+timing pair) must not be approved.
function takeReader(work,jobs,cache) {
  const file = path.join(work,"metrics.json");
  const metrics = fs.existsSync(file) ? readJson(file) : [];
  const byTake = new Map(), byHash = new Map(), seen = new Map();
  const missingSources=[];
  function remember(m) {
    if (!ID.test(m.takeId) || !ID.test(m.sha256)) return;
    byTake.set(m.takeId,m);
    if (!byHash.has(m.sha256)) byHash.set(m.sha256,new Set());
    byHash.get(m.sha256).add(m.voiceId);
  }
  for (const m of [...(jobs.origins || []),...metrics]) remember(m);
  if (jobs.candidate) require("./voiceCandidate").register(jobs,byTake,byHash,remember);
  const direct = renderOrigins(work,jobs,remember);
  // Older work predates the copy ledger. Only when explicitly requested, look
  // up the exact expected local MP3s. Never scan a cache or check overrides.
  if (!jobs.pilot && !jobs.publicOnly) {
    for (const row of uniqueTakes(jobs.entries)) {
      const copied=jobs.channel==="edge" || (jobs.style==="edge-beats" && row.category==="award-winner");
      if (!copied || byTake.has(row.takeId)) continue;
      let bytes;
      try { if (cache) bytes=edgeFile(cache,row); }
      catch { throw new Error("本機快取對照檔未能通過檢查，請核對錄音編號 "+row.takeId); }
      if (bytes) remember({takeId:row.takeId,voiceId:row.voiceId,sha256:digest(bytes)});
      else missingSources.push(row.takeId);
    }
  }
  function read(row,baseline=false) {
    const result=readTake(work,row,baseline,jobs.pilot);
    if (direct && !baseline) {
      const problem = direct.get(row.takeId);
      if (problem) throw issue(problem,"整句製作紀錄缺失或不符。編號 "+row.takeId);
      // A pilot can have a separate matched-trial copy. Verify the original
      // against the renderer and leave the pilot mixer's own checks in place.
      const raw = jobs.pilot ? readTake(work,row).metadata : result.metadata;
      const known = byHash.get(raw.sha256);
      if (known && !known.has(row.voiceId)) throw issue("wrong-voice","整句錄音與已知聲線不符。編號 "+row.takeId);
      if (raw.ext!=="wav" || byTake.get(row.takeId)?.sha256!==raw.sha256) {
        throw issue("wrong-take","整句錄音與原始 WAV 摘要不符。編號 "+row.takeId);
      }
      if (direct.requireMono24k && !jobs.pilot && (result.rate !== 24000 || result.channels !== 1)) {
        throw issue("invalid-audio","新批次錄音須為單聲道 24 kHz PCM16 WAV。編號 "+row.takeId);
      }
    }
    if (jobs.pilot || (jobs.publicOnly && !metrics.length)) return result;
    const {sha256,ext}=result.metadata;
    if (jobs.channel==="edge" && ext!=="mp3") throw issue("edge-format","Edge 備援只接受 MP3。");
    const original=byTake.get(row.takeId), voices=byHash.get(sha256);
    const previous=seen.get(sha256);
    if ((original && original.voiceId!==row.voiceId) || (voices && !voices.has(row.voiceId)) ||
        (previous && previous.voiceId!==row.voiceId)) {
      const err=issue("wrong-voice","錄音與已知聲線不符，請核對原檔。編號 "+row.takeId);
      // When the source ledger identifies the owner, flag only the misplaced
      // copy. Without a trusted owner, both voices need to be checked.
      if (previous && (!voices || voices.size!==1)) err.other=previous.takeId;
      throw err;
    }
    if (original?.previousSha256 && (original.sha256!==sha256 || ext!=="wav" ||
        result.metadata.durationMs!==original.durationMs)) {
      throw issue("wrong-take","已選全句錄音與候選來源不符。編號 "+row.takeId);
    }
    if (voices && original?.sha256!==sha256) {
      throw issue("wrong-take","這段錄音屬於另一個編號，請核對原檔。編號 "+row.takeId);
    }
    seen.set(sha256,row);
    result.replacement=!!original && (original.sha256!==sha256 || !!original.previousSha256);
    result.measured=original?.sha256===sha256 ? original : null;
    return result;
  }
  return {read,metrics,missingSources};
}

function decisions(record,jobs) {
  if (record.channel && record.channel!==jobs.channel) throw new Error("核音紀錄屬於另一個音庫。");
  const approved=new Set(record.approved || []);
  const renew=new Set(record.renew || []);
  const flags=new Map((record.flags || []).map(f=>[f.token,f.decision]));
  const scopes=reviewScopes(jobs.entries);
  function state(row,token) {
    if (flags.has(token)) return flags.get(token)==="rejected" ? "rejected" : "correction";
    if (renew.has(token)) return "scope-changed";
    if (!approved.has(token)) return "pending";
    return record.schema===2 && record.scopes?.[token]===scopes.get(row.takeId) ? "approved" : "scope-changed";
  }
  return {scopes,state};
}

// History contains no private copy, filenames or reviewer comments. Preserve
// efforts on a revised take, while counting decisions only on the current token.
function auditStats(items,history) {
  const ids=new Set(items.map(i=>i.row.takeId));
  const reviewed=new Set(), rework=new Set(), hashes=new Set();
  const totals={takes:items.length, durationMs:0, audioBytes:0, storedBytes:0, plays:0,
    listenMs:0, decisionMs:0, approved:0, pending:0, flagged:0, unavailable:0, sourceMatched:0};
  for (const item of items) {
    const {asset,state}=item;
    if (asset) {
      totals.durationMs+=asset.durationMs;
      if (asset.sourceMatched) totals.sourceMatched++;
      totals.audioBytes+=asset.bytes;
      if (!hashes.has(asset.sha256)) totals.storedBytes+=asset.bytes;
      hashes.add(asset.sha256);
    }
    const key=state==="scope-changed" ? "pending" : ["correction","rejected"].includes(state) ? "flagged" : state;
    totals[key]++;
  }
  for (const event of history) {
    if (!ids.has(event.takeId)) continue;
    if (event.action==="heard") totals.plays++;
    for (const key of ["listenMs","decisionMs"]) {
      if (Number.isSafeInteger(event[key]) && event[key]>0) totals[key]+=event[key];
    }
    if (["approved","rejected","correction","pending"].includes(event.action)) reviewed.add(event.takeId);
    if (["rejected","correction","pending"].includes(event.action)) rework.add(event.takeId);
  }
  return {...totals,reviewed:reviewed.size,rework:rework.size,
    reworkRate:reviewed.size ? Math.round(rework.size/reviewed.size*10000)/10000 : null};
}

function coverage(options) {
  const jobs=readJson(path.join(options.work,"jobs.json"));
  const checked=checkSource(jobs,options);
  const shared=usages(jobs.entries);
  const receipt=options.review ? readJson(options.review) : {};
  const {state}=decisions(receipt,jobs);
  const history=Array.isArray(receipt.history) ? receipt.history : [];
  const reader=takeReader(options.work,jobs,options.cache);
  const items=new Map();
  for (const row of uniqueTakes(jobs.entries)) {
    const item={row};
    items.set(row.takeId,item);
    try {
      const {metadata,bytes,token,replacement,measured}=reader.read(row);
      item.state=state(row,token);
      item.replacement=replacement;
      item.asset={sha256:metadata.sha256,durationMs:metadata.durationMs,bytes:bytes.length,sourceMatched:!!measured};
    } catch (err) {
      item.state="unavailable";
      item.reason=err.issue || "invalid-audio";
      if (err.other) Object.assign(items.get(err.other),{state:item.state,reason:item.reason,asset:null});
    }
  }
  const targets=options["role-matrix"] || options.roleMatrix || options.voices || options.personalities || options.emotions
    ? roleChoices(options) : jobs.roles;
  const edge=jobs.channel==="edge";
  const roles=targets.map(role=>{
    const matches=row=>row.voiceId===role.voiceId &&
      (edge || (row.personality===role.personality && row.emotion===role.emotion));
    const prepared=jobs.roles.some(matches);
    const entries=prepared ? jobs.entries.filter(row=>matches(row) ||
      (row.category==="award-winner" && row.voiceId===role.voiceId)) : [];
    const counts=auditStats([...new Set(entries.map(row=>items.get(row.takeId)))],history);
    return {...role,prepared,cues:entries.length,readyForReview:prepared && entries.length>0 && !counts.unavailable,...counts};
  });
  const all=[...items.values()];
  const issues=[];
  for (const {row,state,reason,replacement} of all) {
    if (state==="approved" || (state==="pending" && !replacement)) continue;
    const {takeId,category,voiceId,personality,emotion}=row;
    issues.push({takeId,voiceId,personality,emotion,category,
      reason:reason || (state==="pending" ? "replacement" : state),
      positions:shared.get(takeId).map(u=>u.number)});
  }
  const totals=auditStats(all,history);
  const layers=[];
  for (const voiceId of new Set(jobs.roles.map(r=>r.voiceId))) {
    for (const layer of ["host","names"]) {
      const selected=all.filter(({row})=>row.voiceId===voiceId && (row.category==="award-winner")===(layer==="names"));
      if (selected.length) layers.push({voiceId,layer,...auditStats(selected,history)});
    }
  }
  return {version:jobs.version,model:jobs.model,sourceChecked:checked,channel:jobs.channel,roles,
    totalCues:jobs.entries.length,uniqueTakes:items.size,sharedTakes:[...shared.values()].filter(g=>g.length>1).length,
    unavailableTakeIds:all.filter(i=>i.state==="unavailable").map(i=>i.row.takeId),
    cacheRequested:Boolean(options.cache),missingSourceTakeIds:reader.missingSources,
    historyAvailable:history.length>0,totals,layers,issues};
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
  const scopes = reviewScopes(jobs.entries);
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
  const {read,metrics} = takeReader(work,jobs,options.cache);
  for (const row of uniqueTakes(jobs.entries)) {
    if (preview && row.category === "award-winner") continue;
    const trials = (jobs.pilot ? [true, false] : [false]).map(baseline => {
      const {bytes, metadata, token, relative, measured, replacement} = read(row,baseline);
      const matched = jobs.pilot && metrics.find(m => m.voiceId === row.voiceId && m.cue === row.key)?.[baseline ? "baseline" : "trial"];
      if (jobs.pilot && metrics.length && (!matched || matched.sha256 !== metadata.sha256)) throw new Error("試聽音檔與響度報告不符。");
      return {
        file: relative, baseline, ...metadata, token, replacement,
        unverified:!measured && !replacement && !preview && !jobs.pilot,
        audio: jobs.pilot || (preview && !relativePreview) || inline ? bytes.toString("base64") : undefined,
        lufs: matched?.lufs ?? measured?.lufs,
        adjustment: measured?.localAdaptation
      };
    });
    cards.push({
      key: row.key, category: row.category, takeId: row.takeId, scopeHash: scopes.get(row.takeId),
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
  checkSource(jobs,options);
  const record = readJson(receipt);
  const {state,scopes} = decisions(record,jobs);
  const reader = takeReader(work,jobs,options.cache);
  return stageFolder(out, async dir => {
    const audio = path.join(dir, "audio");
    fs.mkdirSync(audio);
    const files = new Set();
    const reviewed = new Map();
    for (const row of uniqueTakes(jobs.entries)) {
      const {bytes, metadata, token} = reader.read(row);
      if (state(row,token)!=="approved") throw new Error("錄音、時間軸或使用位置未核准，請用新版核音頁重新核對。");
      reviewed.set(row.takeId, {...metadata, approval: token});
      const file = audioFileName(metadata);
      if (!files.has(file)) fs.writeFileSync(path.join(audio, file), bytes, {flag:"wx"});
      files.add(file);
    }
    const manifest = {...jobs, reviewScopes:Object.fromEntries(scopes),
      entries: jobs.entries.map(e => ({...e, ...reviewed.get(e.takeId)}))};
    delete manifest.origins;
    delete manifest.renderId;
    validateManifest(manifest, data);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest), {flag:"wx"});
    return {version: jobs.version, assets: files.size, entries: manifest.entries.length};
  });
}

module.exports = {
  loadShow, loadRoleMatrix, RECOMMENDED_ROLE_PAIRS, roleChoices, prepare, review, coverage, build, readTake, uniqueTakes, takeReader
};
