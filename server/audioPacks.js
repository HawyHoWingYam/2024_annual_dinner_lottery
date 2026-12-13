"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const crypto = require("node:crypto");
const {
  digest, selectRole, performance, scriptHash, getPronunciation, buildExpectedClipPlan, planSignature,
  DEFAULT_PERSONALITY, DEFAULT_EMOTION, publicCaption
} = require("./speechPlan");
const { audioInfo, validateSegments, MAX_AUDIO_BYTES } = require("./audioFormat");

const CHANNELS = ["roles", "edge"];
const SCHEMA = 1;
const MAX_METADATA = 64 * 1024 * 1024;
const HEX = /^[a-f0-9]{64}$/;
const EDGE_MODEL = "edge-neural-24k-legacy";
const channelFor = options => options?.edgeOnly ? "edge" : "roles";
const isName = key => key.startsWith("award_winner_");
function requireThat(condition, message = "無效或不完整的音庫。") {
  if (!condition) throw new Error(message);
}
function versionId(version) {
  requireThat(typeof version === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(version),
    "版本請用英數字、連字號或底線。");
  return version;
}
function roleKey(role) {
  return [role.voiceId, role.personality, role.emotion].join("/");
}
function entryKey(clipKey, role, edge = false) {
  return JSON.stringify([clipKey, edge || isName(clipKey) ? role.voiceId : roleKey(role)]);
}
function audioFileName(entry) {
  requireThat(typeof entry.sha256 === "string" && HEX.test(entry.sha256) &&
    ["wav", "mp3"].includes(entry.ext), "音檔摘要或格式無效。");
  return entry.sha256 + "." + entry.ext;
}
function planRows({awardsSections = [], prizes = []}) {
  const plan = buildExpectedClipPlan({awardsSections, prizes});
  const keys = new Set();
  for (const item of plan) {
    requireThat(!keys.has(item.key), "名單或獎項有重複識別碼。同部門同名者須有各自的 winner_id。");
    keys.add(item.key);
  }
  return plan;
}

// A model ID must also distinguish any changes to voice references, converter,
// post-processing, or pronunciation method. A take can cover multiple cue keys.
function prepareJobs(data, {version, channel = "roles", model, roles, style = "expressive"}) {
  versionId(version);
  requireThat(CHANNELS.includes(channel) && ["original", "expressive", "edge-beats"].includes(style));
  if (style === "edge-beats") model = "edge-beats-1";
  if (channel === "edge") {
    style = "original";
    model = EDGE_MODEL;
  }
  requireThat(typeof model === "string" && /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,99}$/.test(model), "請提供音色及模型修訂編號。");
  requireThat(Array.isArray(roles) && roles.length && roles.length <= 105, "請指定有效的角色組合。");
  const selected = new Map();
  for (const input of roles) {
    const role = selectRole(input);
    if (channel === "edge") {
      role.personality = DEFAULT_PERSONALITY;
      role.emotion = DEFAULT_EMOTION;
    }
    selected.set(roleKey(role), role);
  }
  const plan = planRows(data);
  const entries = new Map();
  for (const role of selected.values()) {
    for (const item of plan) {
      const id = entryKey(item.key, role, channel === "edge");
      if (entries.has(id)) continue;
      const display = item.text;
      const pronunciation = item.pronunciation || "";
      const delivery = performance(item, role, channel, style);
      const hash = scriptHash(display, pronunciation);
      const takeId = digest(JSON.stringify([SCHEMA, channel, model, isName(item.key) ? hash : "", delivery]));
      entries.set(id, {
        key: item.key, category: item.category, text: display, pronunciation, scriptHash: hash,
        ...delivery, takeId
      });
    }
  }
  return {
    schema: SCHEMA, version, channel, style, model, roles: [...selected.values()],
    planHash: planSignature(plan), entries: [...entries.values()]
  };
}

// This receipt means the operator reviewed these exact bytes with this text and
// these timings. A checksum detects accidental swaps, it is not a digital signature.
function reviewToken(entry) {
  return digest(JSON.stringify([
    entry.takeId, entry.sha256, entry.ext, entry.durationMs, entry.timingSource, entry.segments
  ]));
}

// A recording can stay identical while its uses change. Bind every original
// display script and stable cue key to the take, independent of CSV ordering.
// Only production and explicit import / verify / rollback need this index.
function reviewScopes(entries) {
  const grouped = new Map();
  for (const {takeId,key,scriptHash} of entries) {
    if (!grouped.has(takeId)) grouped.set(takeId,[]);
    grouped.get(takeId).push(JSON.stringify([key,scriptHash]));
  }
  for (const [takeId,uses] of grouped) {
    grouped.set(takeId,digest(JSON.stringify(["uses-v1",takeId,uses.sort()])));
  }
  return grouped;
}

function verifyEntry(entry) {
  audioFileName(entry);
  requireThat(Number.isInteger(entry.durationMs) && entry.durationMs > 0 && entry.durationMs <= 120000);
  requireThat(["measured", "estimated", "aligned"].includes(entry.timingSource));
  const segments = validateSegments(entry.spokenText, entry.segments, entry.durationMs);
  requireThat(entry.approval === reviewToken({ ...entry, segments }), "錄音或時間軸未核准，請重新試聽。");
}

function validateManifest(manifest, data) {
  requireThat(manifest?.schema === SCHEMA && !manifest.pilot, "未支援的音庫格式或試音包。");
  requireThat(!manifest.synthetic || data.synthetic === true, "測試音庫不可用作正式音庫。");
  const expected = prepareJobs(data, manifest);
  requireThat(manifest.channel === expected.channel && expected.model === manifest.model &&
    expected.style === manifest.style && expected.planHash === manifest.planHash, "名單、讀音或稿件已改動，請重新製作受影響的台詞。");
  requireThat(Array.isArray(manifest.entries) && expected.entries.length === manifest.entries.length, "音庫缺句或有額外台詞。");
  requireThat(Array.isArray(manifest.roles) && manifest.roles.length === expected.roles.length &&
    manifest.roles.every((r, i) => roleKey(r) === roleKey(expected.roles[i])), "聲線索引不符。");
  const byRole = new Map(expected.entries.map(row => [entryKey(row.key, row), row]));
  const unique = new Map();
  for (const row of manifest.entries) {
    const key = entryKey(row.key, row);
    const intended = byRole.get(key);
    requireThat(intended && Object.keys(intended).every(k => row[k] === intended[k]),
      "稿件、角色或讀音版本不一致。");
    byRole.delete(key);
    verifyEntry(row);
    requireThat(manifest.channel !== "edge" || row.ext === "mp3", "Edge 備援只接受已核音的 MP3。");
    const existing = unique.get(row.takeId);
    requireThat(!existing || existing.approval === row.approval, "同一句不同音檔，請明確指定音色版本。");
    unique.set(row.takeId, row);
  }
  // Existing installed schema 1 and synthetic packs have no use receipts.
  // Do not change the runtime lookup path or legacy clip identity.
  if (Object.hasOwn(manifest,"reviewScopes")) {
    const scopes = manifest.reviewScopes;
    requireThat(scopes && Object.keys(scopes).length===unique.size, "核音用途紀錄不完整。");
    const voices = new Map();
    for (const [takeId,scope] of reviewScopes(expected.entries)) {
      const row = unique.get(takeId);
      requireThat(scopes[takeId]===scope, "錄音用途或原稿已變動，請重新核音。");
      requireThat(!voices.has(row.sha256) || voices.get(row.sha256)===row.voiceId,
        "同一錄音不可跨聲線使用。");
      voices.set(row.sha256,row.voiceId);
    }
  }
  return unique;
}

function requireFolder(dir) {
  const stat = fs.lstatSync(dir);
  requireThat(stat.isDirectory() && !stat.isSymbolicLink(), "音庫只接受本機實體資料夾。");
}
function readBytes(filename, maxBytes = MAX_AUDIO_BYTES) {
  const stat = fs.lstatSync(filename);
  requireThat(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= maxBytes, "音庫檔案不完整或路徑無效。");
  return fs.readFileSync(filename);
}
function readManifest(folder, expectedDigest) {
  requireFolder(folder);
  const bytes = readBytes(path.join(folder, "manifest.json"), MAX_METADATA);
  if (expectedDigest) requireThat(digest(bytes) === expectedDigest, "音庫索引已變動。");
  return JSON.parse(bytes.toString("utf8"));
}

async function verifyAudio(folder, entries, copyTo = null) {
  const audio = path.join(folder, "audio");
  requireFolder(audio);
  if (copyTo) await fsp.mkdir(path.join(copyTo, "audio"));
  const checked = new Map();
  for (const entry of entries) {
    // File names never come from a path in the package.
    const name = audioFileName(entry);
    if (!checked.has(name)) {
      const filename = path.join(audio, name);
      const stat = await fsp.lstat(filename);
      requireThat(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_AUDIO_BYTES);
      const data = await fsp.readFile(filename);
      requireThat(digest(data) === entry.sha256, "音檔摘要不符。");
      const info = audioInfo(data, entry.ext);
      if (copyTo) await fsp.writeFile(path.join(copyTo, "audio", name), data, {flag: "wx"});
      checked.set(name, info.durationMs);
    }
    requireThat(checked.get(name) === entry.durationMs, "音檔長度不符。");
  }
  return checked.size;
}

// Never merge into a live directory. All ownership is limited to a fresh sibling
// staging directory, so interrupted imports preserve the previous active release.
async function stageFolder(target, write) {
  const destination = path.resolve(target);
  requireThat(!fs.existsSync(destination), "目標版本已存在，請選用新版本。");
  const parent = path.dirname(destination);
  await fsp.mkdir(parent, {recursive: true});
  requireFolder(parent);
  const staging = await fsp.mkdtemp(path.join(parent, ".audio-staging-"));
  try {
    const result = await write(staging);
    await fsp.rename(staging, destination);
    return result;
  } catch (err) {
    if (path.dirname(staging) === parent && path.basename(staging).startsWith(".audio-staging-")) {
      await fsp.rm(staging, {recursive: true, force: true});
    }
    throw err;
  }
}

function createPackStore(cacheDir) {
  const root = path.join(cacheDir, "packs");
  const pointer = channel => path.join(root, channel + ".json");
  const directory = (channel, version) => path.join(root, channel + "-" + versionId(version));
  const state = {};
  const unavailable = new Set();

  function reload(channel) {
    const file = pointer(channel);
    try {
      if (!fs.existsSync(file)) {
        const orphaned = fs.existsSync(root) && fs.readdirSync(root).some(name => name.startsWith(channel + "-"));
        requireThat(!state[channel]?.active && !orphaned);
        state[channel] = {};
        return;
      }
      requireFolder(root);
      const {active, previous} = JSON.parse(readBytes(file, 2048).toString("utf8"));
      requireThat(HEX.test(active?.hash) && (!previous || HEX.test(previous.hash)));
      if (previous) versionId(previous.version);
      const folder = directory(channel, active.version);
      const manifest = readManifest(folder, active.hash);
      requireThat(manifest.channel === channel && manifest.version === active.version && manifest.schema === SCHEMA);
      requireThat(!manifest.synthetic || fs.existsSync(path.join(cacheDir, ".synthetic-testing")));
      requireFolder(path.join(folder, "audio"));
      manifest.roles = manifest.roles.map(selectRole);
      const entries = new Map();
      for (const row of manifest.entries) {
        verifyEntry(row);
        requireThat(row.scriptHash === scriptHash(row.text, row.pronunciation));
        const key = entryKey(row.key, selectRole(row), channel === "edge");
        requireThat(!entries.has(key));
        entries.set(key,row);
      }
      state[channel] = {active, previous, manifest, entries, folder};
    } catch {
      // A corrupt active pack must not silently start using other voices.
      state[channel] = {error: "音庫索引無效。請核對版本後恢復。"};
    }
  }

  function refreshPacks() {
    unavailable.clear();
    CHANNELS.forEach(reload);
    return getPackStatus();
  }

  function getPackStatus() {
    return {
      activeVersion: state.roles.active?.version ?? null,
      previousVersion: state.roles.previous?.version ?? null,
      edgeVersion: state.edge.active?.version ?? null,
      previousEdgeVersion: state.edge.previous?.version ?? null,
      roles: state.roles.manifest?.roles || [],
      edgeRoles: state.edge.manifest?.roles || [],
      model: state.roles.manifest?.model ?? null,
      error: state.roles.error || state.edge.error || (unavailable.size ? "音檔已變動，請重新驗證。" : null)
    };
  }

  function handles(req) {
    const selected = state[channelFor(req)];
    return Boolean(req.edgeOnly || selected.active || selected.error);
  }

  function lookup(req, audio = true) {
    const {entries, folder, active} = state[channelFor(req)];
    if (!active || !req.clipKey) return null;
    const item = entries.get(entryKey(req.clipKey, selectRole(req), req.edgeOnly));
    if (!item || unavailable.has(item.sha256) ||
      item.scriptHash !== scriptHash(req.text, req.pronunciation ?? getPronunciation(req.winner))) return null;
    if (!audio) return item;
    const filePath = path.join(folder, "audio", audioFileName(item));
    try {
      requireFolder(root);
      requireFolder(folder);
      requireFolder(path.dirname(filePath));
      const buffer = readBytes(filePath);
      requireThat(digest(buffer) === item.sha256);
      return {
        buffer, filePath, audioMime: item.ext === "wav" ? "audio/wav" : "audio/mpeg",
        source: req.edgeOnly ? "edge" : "pack", version: active.version, verified: true,
        sha256: item.sha256, durationMs: item.durationMs,
        segments: item.pronunciation ? item.segments.map(s => ({...s,text:""})) : item.segments,
        timingSource: item.timingSource, motionPreset: item.motionPreset,
        // The public caption always keeps the original name, never its reading.
        spokenText: isName(item.key) ? item.text : publicCaption(item.spokenText)
      };
    } catch {
      unavailable.add(item.sha256);
      return null;
    }
  }

  async function change(channel, work) {
    await fsp.mkdir(root, {recursive: true});
    requireFolder(root);
    const lock = path.join(root, ".change-" + channel);
    await fsp.mkdir(lock);
    const temp = path.join(lock, crypto.randomUUID());
    try {
      reload(channel);
      const next = await work(state[channel]);
      await fsp.writeFile(temp, JSON.stringify(next), {flag: "wx"});
      await fsp.rename(temp, pointer(channel));
      return refreshPacks();
    } finally {
      await fsp.unlink(temp).catch(() => {});
      await fsp.rmdir(lock).catch(() => {});
    }
  }

  async function importPack(source, data = {}) {
    const channel = channelFor(data);
    const manifest = readManifest(source);
    requireThat(manifest.channel === channel, "音庫類型不符。");
    const unique = validateManifest(manifest, data);
    const bytes = JSON.stringify(manifest);
    return change(channel, async current => {
      const target = directory(channel, manifest.version);
      await stageFolder(target, async folder => {
        await verifyAudio(source, unique.values(), folder);
        await fsp.writeFile(path.join(folder, "manifest.json"), bytes, {flag: "wx"});
      });
      return { active: {version: manifest.version, hash: digest(bytes)}, previous: current.active || null };
    });
  }

  async function verifyPack(data = {}, destination = null) {
    const channel = channelFor(data);
    const selected = state[channel];
    requireThat(selected.active, "未啟用音庫。");
    const manifest = readManifest(selected.folder, selected.active.hash);
    const unique = validateManifest(manifest, data);
    const assets = destination ? await stageFolder(destination, async folder => {
      const n = await verifyAudio(selected.folder, unique.values(), folder);
      await fsp.writeFile(path.join(folder, "manifest.json"), JSON.stringify(manifest), {flag: "wx"});
      return n;
    }) : await verifyAudio(selected.folder, unique.values());
    return {channel, version: manifest.version, assets, entries: manifest.entries.length};
  }

  async function rollbackPack(data = {}) {
    const channel = channelFor(data);
    return change(channel, async current => {
      const previous = current.previous;
      requireThat(previous, "未有可回退版本。");
      const source = directory(channel, previous.version);
      const manifest = readManifest(source, previous.hash);
      const unique = validateManifest(manifest, data);
      await verifyAudio(source, unique.values());
      return {active: previous, previous: current.active};
    });
  }

  refreshPacks();
  return {root, handles, lookup, refreshPacks, getPackStatus, importPack, rollbackPack, verifyPack,
    exportPack: (destination, data) => verifyPack(data, destination)};
}

module.exports = {
  createPackStore, prepareJobs, validateManifest, reviewToken, reviewScopes, audioFileName, stageFolder, readBytes, EDGE_MODEL
};
