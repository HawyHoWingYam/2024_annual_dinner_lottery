const { randomUUID } = require("node:crypto");
const { VOICE_PROFILES } = require("./speechPlan");

function validTrim(db) {
  return Number.isFinite(db) && Math.abs(db) <= 6 && Number.isInteger(db * 2);
}

// One output lease per show. A newly opened second page can watch, never preempt.
// This is a routing identifier, not a user credential.
function createStageChannel({ emit, changed, onLost, now = Date.now, leaseMs = 5200 }) {
  const instanceId = randomUUID();
  leaseMs = Number.isFinite(leaseMs) && leaseMs > 0 ? leaseMs : 5200;
  let nextLeaseId = 0;
  let leaseId = null;
  let owner = null;
  let seq = 0;
  let lastSeen = 0;
  let stats = {};
  let revision = 0;
  let connected = false;
  let closed = false;
  const LEASE_FIELDS = ["audioReady", "rigReady", "cameraActive", "liveReady", "silent"];
  const TEXT_FIELDS = ["warning", "cameraWarning", "output", "voiceDevice", "engine", "cameraState", "cameraMode", "phase", "trackerPreload", "requestedDelegate"];
  const NUMBER_FIELDS = ["fps", "cameraFps", "frameAgeMs", "dropped", "audioLatencyMs", "p95", "maxFrame", "stalls", "p99",
    "glitches", "vcMs", "vcPeakMs", "maxGapMs", "queueDrops", "reserveMs", "faceAgeMs", "leftHandAgeMs", "rightHandAgeMs",
    "leftFootAgeMs", "rightFootAgeMs", "poseAgeMs", "stageFps", "stageP95", "stageP99", "stageMax", "stageStalls", "poseFps", "handFps", "faceFps"];
  function resetOwner() {
    owner = null;
    leaseId = null;
    connected = false;
    stats = {};
    lastSeen = 0;
  }

  function release(reason) {
    if (!owner) return;
    const prev = owner;
    resetOwner();
    revision++;
    emit("mc", { instanceId, stageId: prev, type: "revoke", seq: ++seq });
    onLost(reason);
    changed("stage-lost");
  }

  function expire() {
    if (closed) return;
    if (owner && now() - lastSeen >= leaseMs) release("主投影心跳逾時，請核對最後播放位置");
  }

  const timer = setInterval(expire, 500);
  timer.unref();
  function owns(stageId) {
    if (closed) return false;
    expire();
    return Boolean(owner && owner === stageId);
  }

  function presence(input) {
    if (closed || !input || typeof input !== "object") return { ok: false, primary: false };
    expire();
    const receivedAt = now();
    const { stageId } = input;
    if (typeof stageId !== "string" || !/^[\w-]{1,90}$/.test(stageId)) return { ok: false, primary: false };
    if (input.release === true) {
      if (owns(stageId)) release("主投影已離開，請核對最後播放位置");
      return { ok: true, primary: false };
    }
    const first = !owner && input.preview !== true && input.claim !== false;
    if (first) {
      owner = stageId;
      leaseId = ++nextLeaseId;
      connected = true;
      revision++;
    }
    if (stageId !== owner) return { ok: true, primary: false, instanceId };
    lastSeen = receivedAt;
    const next = {};
    const data = input.stats || {};
    for (const key of LEASE_FIELDS) next[key] = data[key] === true;
    for (const key of TEXT_FIELDS) next[key] = String(data[key] || "").slice(0, 160);
    for (const key of NUMBER_FIELDS) {
      if (Number.isFinite(data[key])) next[key] = Math.max(0, Math.round(data[key] * 10) / 10);
    }
    next.devices = Array.isArray(data.devices) ? data.devices.filter(d =>
      d && ["audioinput", "audiooutput", "videoinput"].includes(d.kind) && typeof d.id === "string"
    ).slice(0, 48).map(d => ({
      id: d.id.slice(0, 180), label: String(d.label || "").slice(0, 80), kind: d.kind
    })) : [];
    next.selected = {};
    for (const key of ["input", "output", "camera"]) next.selected[key] = String(data.selected?.[key] || "").slice(0, 180);
    if (typeof data.selected?.aecNs === "boolean") next.selected.aecNs = data.selected.aecNs;
    if (data.delegates && typeof data.delegates === "object") {
      const delegates = {};
      for (const key of ["face", "hand", "pose"]) {
        const val = data.delegates[key];
        if (val === "GPU" || val === "CPU") delegates[key] = val;
      }
      if (Object.keys(delegates).length > 0) next.delegates = delegates;
    }
    if (typeof data.profileRevision === "string" && /^[a-f0-9]{16,64}$/i.test(data.profileRevision)) {
      next.profileRevision = data.profileRevision.toLowerCase();
      if (typeof data.profileVoiceId === "string" && Object.hasOwn(VOICE_PROFILES, data.profileVoiceId)) {
        next.profileVoiceId = data.profileVoiceId;
      }
    }
    next.trimRevision = typeof data.trimRevision === "string" ? data.trimRevision.slice(0, 80) : "";
    next.voiceTrim = {};
    for (const id of Object.keys(VOICE_PROFILES)) {
      const db = data.voiceTrim?.[id];
      if (next.selected.input && next.trimRevision && validTrim(db)) next.voiceTrim[id] = db;
    }
    const flagged = LEASE_FIELDS.concat(TEXT_FIELDS).some(key => next[key] !== stats[key]) ||
      next.profileRevision !== stats.profileRevision || next.profileVoiceId !== stats.profileVoiceId ||
      next.trimRevision !== stats.trimRevision ||
      JSON.stringify(next.voiceTrim) !== JSON.stringify(stats.voiceTrim) ||
      JSON.stringify(next.devices) !== JSON.stringify(stats.devices) ||
      JSON.stringify(next.selected) !== JSON.stringify(stats.selected) ||
      JSON.stringify(next.delegates || null) !== JSON.stringify(stats.delegates || null);
    stats = next;
    if (flagged || first) {
      revision++;
      changed("stage-status");
    }
    return { ok: true, primary: true, instanceId, seq, leaseMs, leaseId, leaseExpiresAt: receivedAt + leaseMs };
  }

  function send(type, payload = {}) {
    if (closed) return seq;
    expire();
    const message = { ...payload, type, instanceId, seq: ++seq, stageId: owner };
    if (owner) emit("mc", message);
    return message.seq;
  }

  function view() {
    expire();
    return { ...stats, connected, revision, lastSeen: lastSeen || null };
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    resetOwner();
  }

  return { presence, owns, send, view, close };
}

module.exports = { createStageChannel, validTrim };
