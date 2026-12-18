"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const {setTimeout: wait} = require("node:timers/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");
const { isDeepStrictEqual } = require("node:util");
const {
  digest, selectRole, performance, scriptHash, getPronunciation, buildExpectedClipPlan, planSignature,
  DEFAULT_PERSONALITY, DEFAULT_EMOTION, publicCaption
} = require("./speechPlan");
const { colloquialChoreography } = require("./edgeScripts");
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
  requireThat(CHANNELS.includes(channel) && ["original", "expressive", "edge-beats", "colloquial"].includes(style));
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

function cloneCanonicalSegments(segments, blankText = false) {
  return segments.map(s => {
    const out = { lang: s.lang, text: blankText ? "" : s.text, startMs: s.startMs, endMs: s.endMs };
    if (Array.isArray(s.visemes) && s.visemes.length > 0) {
      out.visemes = s.visemes.map(v => ({ startMs: v.startMs, endMs: v.endMs, viseme: v.viseme }));
    }
    return out;
  });
}

function verifyEntry(entry) {
  audioFileName(entry);
  requireThat(Number.isInteger(entry.durationMs) && entry.durationMs > 0 && entry.durationMs <= 120000);
  requireThat(["measured", "estimated", "aligned"].includes(entry.timingSource));
  if (Object.hasOwn(entry, "choreography")) {
    const expectedChoreo = colloquialChoreography(entry);
    requireThat(expectedChoreo && isDeepStrictEqual(entry.choreography, expectedChoreo), "動作編排中繼資料未經核准。");
  }
  const segments = validateSegments(entry.spokenText, entry.segments, entry.durationMs);
  requireThat(entry.approval === reviewToken({ ...entry, segments }), "錄音或時間軸未核准，請重新試聽。");
  return segments;
}

function validateManifest(manifest, data) {
  requireThat(manifest?.schema === SCHEMA && !manifest.pilot, "未支援的音庫格式或試音包。");
  requireThat(!manifest.synthetic || data.synthetic === true, "測試音庫不可用作正式音庫。");
  // The CLI states the intended use explicitly. Older event packages omit
  // the fixture marker. Check the same rule during verify, export and rollback.
  if (typeof data.fixture === "boolean") {
    requireThat((manifest.fixture === true) === data.fixture, "音庫用途不符。請使用獨立排練快取。");
  }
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
    requireThat(intended && Object.keys(intended).every(k => isDeepStrictEqual(row[k], intended[k])),
      "稿件、角色或讀音版本不一致。");
    byRole.delete(key);
    const canonicalSegments = verifyEntry(row);
    requireThat(manifest.channel !== "edge" || row.ext === "mp3", "Edge 備援只接受已核音的 MP3。");
    const canonicalRow = { ...row, segments: canonicalSegments };
    const existing = unique.get(row.takeId);
    requireThat(!existing || existing.approval === row.approval, "同一句不同音檔，請明確指定音色版本。");
    unique.set(row.takeId, canonicalRow);
  }
  // Existing installed schema 1 and synthetic packs have no use receipts.
  // Do not change the runtime lookup path or legacy clip identity.
  if (Object.hasOwn(manifest,"reviewScopes")) {
    const scopes = manifest.reviewScopes;
    requireThat(scopes && Object.keys(scopes).length===unique.size, "核音用途紀錄不完整。");
    for (const [takeId,scope] of reviewScopes(expected.entries)) {
      requireThat(scopes[takeId]===scope, "錄音用途或原稿已變動，請重新核音。");
    }
  }
  // Only synthetic packs without use receipts may share a test tone across voices.
  if (manifest.synthetic !== true || Object.hasOwn(manifest, "reviewScopes")) {
    const voices = new Map();
    for (const row of unique.values()) {
      requireThat(!voices.has(row.sha256) || voices.get(row.sha256)===row.voiceId,
        "同一錄音不可跨聲線使用。");
      voices.set(row.sha256,row.voiceId);
    }
  }
  return unique;
}

const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EMFILE"]);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
function isTransientFsError(err) {
  return Boolean(err && typeof err.code === "string" && TRANSIENT_FS_CODES.has(err.code));
}
function withTransientFsRetry(fn, delays = [10, 25]) {
  let first;
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!isTransientFsError(err)) throw err;
      first ??= err;
      if (attempt >= delays.length) throw first;
      Atomics.wait(SLEEP_BUFFER, 0, 0, delays[attempt]);
    }
  }
}
function pathExistsSync(target) {
  try {
    withTransientFsRetry(() => fs.lstatSync(target));
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}
function checkFolder(dir) {
  const stat = fs.lstatSync(dir);
  requireThat(stat.isDirectory() && !stat.isSymbolicLink(), "音庫只接受本機實體資料夾。");
}
function requireFolder(dir) {
  withTransientFsRetry(() => checkFolder(dir));
}
function readBytes(filename, maxBytes = MAX_AUDIO_BYTES) {
  return withTransientFsRetry(() => {
    const stat = fs.lstatSync(filename);
    requireThat(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= maxBytes, "音庫檔案不完整或路徑無效。");
    return fs.readFileSync(filename);
  });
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

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
async function renameWithRetry(src, dest, delays = [15, 30, 45]) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fsp.rename(src, dest);
    } catch (err) {
      if (!err || !RENAME_RETRY_CODES.has(err.code) || attempt >= delays.length) throw err;
      await wait(delays[attempt]);
    }
  }
}

// Never merge into a live directory. All ownership is limited to a fresh sibling
// staging directory, so interrupted imports preserve the previous active release.
async function stageFolder(target, write) {
  const destination = path.resolve(target);
  requireThat(!pathExistsSync(destination), "目標版本已存在，請選用新版本。");
  const parent = path.dirname(destination);
  await fsp.mkdir(parent, {recursive: true});
  requireFolder(parent);
  const staging = await fsp.mkdtemp(path.join(parent, ".audio-staging-"));
  try {
    const result = await write(staging);
    await renameWithRetry(staging, destination);
    return result;
  } catch (err) {
    if (path.dirname(staging) === parent && path.basename(staging).startsWith(".audio-staging-")) {
      await fsp.rm(staging, {recursive: true, force: true, maxRetries: 3, retryDelay: 20});
    }
    throw err;
  }
}

// Every owner gets a unique empty child. Only the process that successfully
// removes that exact child can rmdir its parent. A delayed second reaper will
// find its old child missing, even if the same channel has been acquired again.
// Never rename, replace, or recursively remove a possibly live lock.
async function acquireChange(root, channel) {
  const lock = path.join(root, ".change-" + channel);
  const stat = fs.statSync(root, {bigint:true});
  const host = os.hostname();
  const local = digest(JSON.stringify([host, fs.realpathSync(root), String(stat.dev), String(stat.ino)])).slice(0,24);
  const token = crypto.randomBytes(12).toString("hex");
  const owner = path.join(lock, `owner-v1-${local}-${process.pid}-${token}`);
  const recovery = "無法確認音庫鎖的本機持有人已結束。請稍後重試，若持續出現請按 docs/audio-recovery.md 復原。";
  const busy = "音庫正在變更，或持有人仍在執行。請等待完成再試。如持續出現請參閱 docs/audio-recovery.md。";
  try {
    await fsp.mkdir(lock);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    let old, pid;
    try {
      requireFolder(lock);
      const contents = fs.readdirSync(lock);
      const match = contents.length === 1 && /^owner-v1-([0-9a-f]{24})-([1-9][0-9]{0,9})-[0-9a-f]{24}$/.exec(contents[0]);
      requireThat(host && stat.ino && match && match[1] === local && Number(match[2]) <= 0x7fffffff);
      old = path.join(lock, contents[0]);
      pid = Number(match[2]);
      requireFolder(old);
    } catch { throw new Error(recovery); }
    // Signal zero checks process existence only. Neither age nor failure to
    // inspect a process (e.g. EPERM) establishes that its owner is dead.
    let dead = false;
    try { process.kill(pid, 0); }
    catch (probe) {
      if (probe.code !== "ESRCH") throw new Error(recovery);
      dead = true;
    }
    if (!dead) throw new Error(busy);
    try {
      await fsp.rmdir(old);
      await fsp.rmdir(lock);
      await fsp.mkdir(lock);
    } catch { throw new Error(recovery); }
  }
  try { await fsp.mkdir(owner); }
  catch (error) {
    await fsp.rmdir(lock).catch(() => {});
    throw error;
  }
  return {
    temp: path.join(root, ".pointer-" + channel + "-" + token + ".tmp"),
    async release() {
      await fsp.rmdir(owner);
      await fsp.rmdir(lock);
    }
  };
}

function createPackStore(cacheDir, { preflight = false } = {}) {
  const root = path.join(cacheDir, "packs");
  const pointer = channel => path.join(root, channel + ".json");
  const directory = (channel, version) => path.join(root, channel + "-" + versionId(version));
  const state = { roles: {}, edge: {} };

  function readPointer(channel) {
    requireFolder(root);
    const {active, previous} = JSON.parse(readBytes(pointer(channel), 2048).toString("utf8"));
    function reference(ref) {
      requireThat(typeof ref?.hash === "string" && HEX.test(ref.hash));
      return {version: versionId(ref.version), hash: ref.hash};
    }
    return {active:reference(active), previous:previous == null ? null : reference(previous)};
  }

  function installedManifest(channel, ref) {
    const manifest = readManifest(directory(channel, ref.version), ref.hash);
    requireThat(manifest.channel === channel && manifest.version === ref.version && manifest.schema === SCHEMA);
    requireThat(!manifest.synthetic || fs.existsSync(path.join(cacheDir, ".synthetic-testing")));
    return manifest;
  }

  function reload(channel, { rethrowTransient = false } = {}) {
    const file = pointer(channel);
    let pointerRead = false;
    let prior;
    try {
      if (!pathExistsSync(file)) {
        const orphaned = pathExistsSync(root) &&
          withTransientFsRetry(() => fs.readdirSync(root)).some(name => name.startsWith(channel + "-"));
        requireThat(!state[channel]?.active && !orphaned);
        state[channel] = {};
        return;
      }
      const {active, previous} = readPointer(channel);
      pointerRead = true;
      prior = previous;
      const folder = directory(channel, active.version);
      const manifest = installedManifest(channel, active);
      if (!preflight) requireFolder(path.join(folder, "audio"));
      manifest.roles = manifest.roles.map(selectRole);
      const entries = new Map();
      for (const row of manifest.entries) {
        const canonicalSegments = verifyEntry(row);
        requireThat(row.scriptHash === scriptHash(row.text, row.pronunciation));
        const key = entryKey(row.key, selectRole(row), channel === "edge");
        requireThat(!entries.has(key));
        entries.set(key, { ...row, segments: canonicalSegments });
      }
      // A copied name can have identical bytes in the two independent packs.
      // Quarantine only the copy in this specific channel and revision.
      state[channel] = {active, previous, manifest, entries, folder, unavailable:new Set()};
    } catch (err) {
      if (isTransientFsError(err)) {
        if (!state[channel].active) {
          state[channel] = {
            previous: pointerRead ? prior : state[channel].previous,
            pointerError: !pointerRead, transientError: true, error: "音庫暫時被系統鎖定，請稍後重試。"
          };
        }
        if (rethrowTransient) throw err;
        return;
      }
      // A corrupt active pack must not silently start using other voices.
      state[channel] = {previous:prior, pointerError: !pointerRead, error: "音庫索引無效。請核對版本後恢復。"};
    }
  }

  function refreshPacks() {
    let firstError;
    for (const channel of CHANNELS) {
      try {
        reload(channel, {rethrowTransient:true});
      } catch (err) {
        firstError ??= err;
      }
    }
    if (firstError) throw firstError;
    return getPackStatus();
  }

  function getPackStatus() {
    const errorFor = pack => pack.error || (pack.unavailable?.size ? "音檔已變動，請重新驗證。" : null);
    const rolesError = errorFor(state.roles), edgeError = errorFor(state.edge);
    return {
      activeVersion: state.roles.active?.version ?? null,
      previousVersion: state.roles.previous?.version ?? null,
      edgeVersion: state.edge.active?.version ?? null,
      previousEdgeVersion: state.edge.previous?.version ?? null,
      roles: state.roles.manifest?.roles || [],
      edgeRoles: state.edge.manifest?.roles || [],
      model: state.roles.manifest?.model ?? null,
      rolesError, edgeError, error: rolesError || edgeError
    };
  }

  function handles(req) {
    const selected = state[channelFor(req)];
    return Boolean(req.edgeOnly || selected.active || selected.error);
  }

  // Inspect the complete active manifest, including takes outside today's
  // plan. Legacy manifests bind the file length only through SHA-256.
  function inspectAudio(edgeOnly) {
    const {entries, folder} = state[edgeOnly ? "edge" : "roles"];
    const files = new Map();
    const audio = path.join(folder, "audio");
    for (const row of entries.values()) {
      const name = audioFileName(row);
      if (!files.has(name)) {
        try {
          const size = withTransientFsRetry(() => {
            checkFolder(audio);
            const file = path.join(audio, name);
            const stat = fs.lstatSync(file);
            requireThat(stat.isFile() && stat.size > 0 && stat.size <= MAX_AUDIO_BYTES);
            const bytes = fs.readFileSync(file);
            requireThat(bytes.length === stat.size && digest(bytes) === row.sha256);
            return stat.size;
          });
          files.set(name, size);
        } catch (err) {
          files.set(name, err.code === "ENOENT" ? "missing" : "corrupt");
        }
      }
      const size = files.get(name);
      if (typeof size === "number" && ["bytes", "byteLength", "sizeBytes"].some(
        key => Object.hasOwn(row, key) && row[key] !== size)) files.set(name, "corrupt");
    }
    const sizes = [...files.values()];
    const verifiedFiles = sizes.filter(size => typeof size === "number").length;
    const missingFiles = sizes.filter(size => size === "missing").length;
    return {
      verified: row => typeof files.get(audioFileName(row)) === "number",
      counts: {uniqueFiles: files.size, verifiedFiles, missingFiles,
        corruptFiles: files.size - verifiedFiles - missingFiles}
    };
  }

  function lookup(req, audio = true) {
    const {entries, folder, active, unavailable} = state[channelFor(req)];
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
        segments: cloneCanonicalSegments(item.segments, Boolean(item.pronunciation)),
        timingSource: item.timingSource, motionPreset: item.motionPreset,
        ...(item.choreography ? { choreography: { ...item.choreography, props: [...item.choreography.props] } } : {}),
        // The public caption always keeps the original name, never its reading.
        spokenText: isName(item.key) ? item.text : publicCaption(item.spokenText)
      };
    } catch (err) {
      if (!isTransientFsError(err)) unavailable.add(item.sha256);
      return null;
    }
  }

  async function change(channel, work) {
    await fsp.mkdir(root, {recursive: true});
    requireFolder(root);
    const {temp, release} = await acquireChange(root, channel);
    const rollbacks = [];
    const onRollback = cleanup => rollbacks.push(cleanup);
    let committed = false;
    try {
      reload(channel, {rethrowTransient:true});
      const next = await work(state[channel], onRollback);
      await fsp.writeFile(temp, JSON.stringify(next), {flag: "wx"});
      await renameWithRetry(temp, pointer(channel));
      committed = true;
      return refreshPacks();
    } finally {
      if (!committed) {
        for (const cleanup of rollbacks.reverse()) {
          try { await cleanup(); } catch { /* Preserve the original failure. */ }
        }
      }
      await fsp.unlink(temp).catch(() => {});
      await release();
    }
  }

  function checkFixtureWrite(data, channel, current) {
    if (data.fixture !== true) return;
    // Recheck after acquiring the channel lock. Another instance may have
    // installed an event pack since the command's initial inspection.
    const reason = "請使用獨立排練快取。";
    requireThat(!current.error, reason);
    for (const version of [current.active, current.previous]) {
      if (version) requireThat(installedManifest(channel, version).fixture === true, reason);
    }
  }

  async function importPack(source, data = {}) {
    const channel = channelFor(data);
    const manifest = readManifest(source);
    requireThat(manifest.channel === channel, "音庫類型不符。");
    const unique = validateManifest(manifest, data);
    const bytes = JSON.stringify(manifest);
    return change(channel, async (current, onRollback) => {
      checkFixtureWrite(data, channel, current);
      requireThat(!(current.error && current.pointerError) || data.recoverPointer === true,
        "音庫指標無法讀取，為免覆寫回退版本已拒絕匯入。請先核對備份或依 docs/audio-recovery.md 明確指定復原。");
      const target = directory(channel, manifest.version);
      await stageFolder(target, async folder => {
        await verifyAudio(source, unique.values(), folder);
        await fsp.writeFile(path.join(folder, "manifest.json"), bytes, {flag: "wx"});
      });
      onRollback(async () => {
        const resolvedTarget = path.resolve(target);
        requireThat(path.dirname(resolvedTarget) === path.resolve(root) &&
          path.basename(resolvedTarget).startsWith(channel + "-"));
        await fsp.rm(resolvedTarget, {recursive: true, force: true, maxRetries: 3, retryDelay: 20});
      });
      return { active: {version: manifest.version, hash: digest(bytes)}, previous: current.active || current.previous || null };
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
      checkFixtureWrite(data, channel, current);
      const previous = current.previous;
      requireThat(previous, "未有可回退版本。");
      const source = directory(channel, previous.version);
      const manifest = installedManifest(channel, previous);
      const unique = validateManifest(manifest, data);
      await verifyAudio(source, unique.values());
      return {active: previous, previous: current.active || null};
    });
  }

  CHANNELS.forEach(channel => reload(channel, {rethrowTransient:false}));
  return {root, handles, lookup, inspectAudio, refreshPacks, getPackStatus, importPack, rollbackPack, verifyPack,
    exportPack: (destination, data) => verifyPack(data, destination)};
}

module.exports = {
  createPackStore, prepareJobs, validateManifest, verifyEntry, reviewToken, reviewScopes,
  audioFileName, stageFolder, readBytes, EDGE_MODEL
};
