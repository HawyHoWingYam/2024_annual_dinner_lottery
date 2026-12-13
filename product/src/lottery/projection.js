import { createMcAudio } from "./mcAudio";
const { presentationKeyframes } = require("./introduce.cjs");

const CAMERA_MODES = new Set(["face", "upper", "full"]);
const hidden = new Set(["audio", "video", "human"]);

function frameMeter(stats) {
  let last = 0;
  let epoch = 0;
  let deltas = [];
  let stalls = 0;
  function measure(t) {
    if (!document.hidden && last) {
      const dt = t - last;
      deltas.push(dt);
      if (dt > 100) stalls++;
    }
    last = document.hidden ? 0 : t;
    if (t - epoch > 1500 && deltas.length) {
      const total = deltas.reduce((n, ms) => n + ms, 0);
      deltas.sort((a, b) => a - b);
      stats.stageFps = deltas.length * 1000 / total;
      stats.stageP95 = deltas[Math.ceil(deltas.length * .95) - 1];
      stats.stageP99 = deltas[Math.ceil(deltas.length * .99) - 1];
      stats.stageMax = deltas[deltas.length - 1];
      stats.stageStalls = stalls;
      epoch = t;
      deltas = [];
    }
    requestAnimationFrame(measure);
  }
  document.addEventListener("visibilitychange", () => { last = 0; });
  requestAnimationFrame(measure);
}

export function createProjection({ iframe, onOwner, onRig, onRefresh, onDismiss, phase }) {
  const stageId = crypto.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2));
  const preview = new URLSearchParams(location.search).has("preview");
  let primary = false;
  let epoch = "";
  let online = false;
  let lastSeq = 0;
  let localSeq = 0;
  let lastLease = 0;
  let leaseDeadline = 0;
  let posting = false;
  let queued = false;
  let mayClaim = !preview;
  // pagehide's beacon can arrive *after* the next document's first heartbeat.
  // Only a reload of the outgoing owner may wait out its previous lease.
  // A duplicate tab or a monitor never silently promotes itself.
  const primaryTab = "onigiri.stage.primary";
  let reclaimUntil = 0;
  try {
    if (!preview && performance.getEntriesByType("navigation")[0]?.type === "reload" &&
        sessionStorage.getItem(primaryTab) === "1") reclaimUntil = performance.now() + 7600;
    sessionStorage.removeItem(primaryTab);
  } catch { /* Storage can be unavailable in a private window. */ }
  let latest;
  let selected = { input: "", output: "", camera: "" };
  let mounted = "";
  let frameLoaded = false;
  let rigReady = false;
  let attempts = 0;
  let probeTimer;
  let recheckTimer;
  let cameraConfig = null;
  let lastVisual;
  let rigWarning = "";
  let deviceWarning = "";
  let activeVisual;
  let rejoinCue;
  const stats = { audioReady: false, liveReady: false, silent: true, cameraActive: false };
  const owns = () => primary && performance.now() < leaseDeadline && online;
  const audio = createMcAudio({
    report, frame, isOutput: owns,
    selected: () => ({ ...selected, port: latest?.director?.vcPort }),
    status: info => { Object.assign(stats, info); announce(); }
  });
  frameMeter(stats);

  async function send(url, data, timeout = 1800) {
    const response = await fetch(url, {
      method: "POST", body: JSON.stringify({ stageId, ...data }),
      headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(timeout)
    });
    if (!response.ok) throw new Error("投影回報未獲確認");
    return response.json();
  }
  async function report(cue, event, extra = {}) {
    if (!owns()) return false;
    const body = { cueId: cue.cueId, seq: cue.seq, event, ...extra };
    // Retry delivery of a lost acknowledgement only. Never replay the cue.
    const attempts = event.startsWith("live-") || event === "started" ? 2 : 1;
    for (let i = 0; i < attempts && owns(); i++) {
      try {
        const r = await send("/api/stage/mc", i ? { ...body, retry:true } : body, attempts === 2 ? 850 : 1800);
        return !!r.accepted;
      } catch { /* A later lease or cue will reject obsolete reports. */ }
    }
    deviceWarning = "播放回報失敗，請核對進度";
    announce();
    return false;
  }

  function post(payload) {
    if (!mounted || !frameLoaded || !iframe.contentWindow) return;
    iframe.contentWindow.postMessage(payload, new URL(mounted).origin);
  }
  function directedFrames(visual) {
    return presentationKeyframes(visual, iframe, CAMERA_MODES.has(visual.mode || latest?.director?.mode));
  }
  function frame(cue, status, timeMs, durationMs, level) {
    if (cue === rejoinCue && status !== "playing") rejoinCue = null;
    if (!rigReady || !owns() || cue.noRig) return;
    // A lost WebGL context or stalled visual feed clears Studio's cue.
    // Rejoin on the next *actual* sample of this same audio route. Never
    // replay sound, restore a gesture, request a device or send an audio ACK.
    if (status === "playing" && cue === rejoinCue && audio.active()?.cue === cue) {
      rejoinCue = null;
      status = "started";
    }
    if (status === "started") activeVisual = { seq: ++localSeq, cueId: cue.cueId };
    if (!activeVisual || activeVisual.cueId !== cue.cueId) return;
    const start = status === "started" ? {
      text: cue.text || "", live: !!cue.live, silent: !!cue.silent, nameReading: !!cue.nameReading,
      segments: cue.segments, personality: cue.personality, emotion: cue.emotion,
      expression: cue.expression, motionPreset: cue.motionPreset, props: cue.props, keyframes: directedFrames(cue)
    } : {};
    post({ type: "AVATAR_AUDIO_FRAME", ...activeVisual, ...start, status, timeMs, durationMs, level });
    if (status !== "started" && status !== "playing") activeVisual = null;
  }
  function stopVisual(stopCamera) {
    activeVisual = null;
    rejoinCue = null;
    cameraConfig = null;
    lastVisual = null;
    post({ type: "AVATAR_STAGE_STOP", seq: ++localSeq, stopCamera });
    if (stopCamera) stats.cameraActive = false;
  }
  function config(data) {
    const { startCamera, stopCamera, calibrate, ...visual } = data;
    lastVisual = visual;
    if (stopCamera) cameraConfig = null;
    if (startCamera && !rigReady) cameraConfig = { mode: data.mode, until: performance.now() + 5500 };
    if (!rigReady || !owns()) return;
    post({ ...visual, keyframes: directedFrames(visual), type: "AVATAR_STAGE_CONFIG", seq: ++localSeq, startCamera, stopCamera,
      calibrate, deviceId: selected.camera || undefined });
  }
  function markRig(value, message = "") {
    const change = value !== rigReady;
    rigWarning = message;
    rigReady = value;
    if (change) onRig(value);
    announce();
  }
  function ready() {
    if (rigReady) return;
    clearTimeout(probeTimer);
    const d = latest?.director || {};
    if (!owns() || d.noRig || !latest?.avatar?.enabled) return;
    markRig(true);
    const startCamera = !!cameraConfig && cameraConfig.mode === d.mode && cameraConfig.until > performance.now();
    cameraConfig = null;
    config({ mode: d.mode || "auto", personality: d.personality, emotion: d.emotion,
      ...lastVisual, startCamera });
    const item = audio.active();
    if (item && !item.done && !item.checking && !item.cue.silent && !item.cue.noRig &&
        Number.isFinite(item.start)) rejoinCue = item.cue;
  }
  function retry() {
    clearTimeout(probeTimer);
    if (rigReady || !mounted || !owns()) return;
    if (++attempts > 3) {
      cameraConfig = null;
      markRig(false, "尚未收到飯糰首幀，可手動重試");
      return;
    }
    post({ type: "AVATAR_STAGE_PING" });
    if (attempts === 2) post({ type: "AVATAR_STAGE_RETRY" });
    if (attempts === 3) iframe.src = mounted;
    probeTimer = setTimeout(retry, attempts === 1 ? 3700 : 2800);
  }
  function embed(url) {
    if (url === mounted) return;
    const prev = mounted;
    mounted = url;
    frameLoaded = false;
    clearTimeout(probeTimer);
    rigReady = false;
    activeVisual = null;
    rejoinCue = null;
    attempts = 0;
    stats.cameraActive = false;
    if (!url && prev) {
      rigWarning = latest?.avatar?.online === false && !latest?.director?.noRig ? "Studio 未連線" : "";
      cameraConfig = null;
      lastVisual = null;
    }
    iframe.src = url || "about:blank";
    if (url) retry();
    announce();
  }
  iframe.addEventListener("load", () => {
    if (!mounted) return;
    frameLoaded = true;
    post({ type: "AVATAR_STAGE_PING" });
  });
  window.addEventListener("message", event => {
    if (!mounted || event.source !== iframe.contentWindow || event.origin !== new URL(mounted).origin) return;
    const m = event.data;
    if (!m || m.protocol !== 2 || m.role !== "stage_primary" || m.characterId !== "onigiri_mc" || !m.externalAudio) return;
    frameLoaded = true;
    if (m.type === "AVATAR_STAGE_READY") ready();
    if (m.type === "AVATAR_STAGE_NOT_READY") {
      stats.cameraActive = false;
      activeVisual = null;
      rejoinCue = null;
      cameraConfig = null;
      lastVisual = null;
      markRig(false, m.status === "context-lost" ? "角色畫面中斷，等候首幀" : "角色載入失敗");
    }
    if (m.type !== "AVATAR_STAGE_STATUS") return;
    if (m.status === "error" && m.detail === "audio-frame-timeout" && activeVisual &&
        m.seq === activeVisual.seq && m.cueId === activeVisual.cueId) {
      const item = audio.active();
      if (item?.cue.cueId === m.cueId && !item.done && !item.cue.silent) {
        activeVisual = null;
        rejoinCue = item.cue;
      }
    } else if (m.status === "camera-devices" && Array.isArray(m.devices)) {
      // Camera identifiers are scoped to the Studio origin.
      stats.devices = (stats.devices || []).filter(d => d.kind !== "videoinput")
        .concat(m.devices.filter(d => d.kind === "videoinput"));
      announce();
    } else if (m.status === "render") {
      Object.assign(stats, { fps: m.fps, p95: m.p95Ms, maxFrame: m.maxMs, p99: m.p99Ms, stalls: m.stalls });
    } else if (["camera-error", "camera-started", "camera-stopped", "tracking"].includes(m.status)) {
      if (m.status !== "tracking") stats.cameraActive = m.status === "camera-started";
      const tr = m.tracking || {};
      const problem = m.detail || tr.warning || "";
      const changed = stats.cameraWarning !== problem;
      Object.assign(stats, {
        cameraWarning: problem, cameraFps: tr.fps, leftFootAgeMs: tr.leftFootAgeMs, rightFootAgeMs: tr.rightFootAgeMs,
        cameraState: m.status, cameraMode: m.mode, frameAgeMs: tr.frameAgeMs, dropped: tr.dropped,
        faceAgeMs: tr.faceAgeMs, poseAgeMs: tr.poseAgeMs, leftHandAgeMs: tr.leftHandAgeMs,
        rightHandAgeMs: tr.rightHandAgeMs, faceFps: tr.faceFps, poseFps: tr.poseFps, handFps: tr.handFps
      });
      if (m.status !== "tracking" || changed) announce();
    }
  });

  async function devices(ask = false) {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) throw new Error("請用本機瀏覽器");
      if (ask) {
        const test = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        test.getTracks().forEach(t => t.stop());
      }
      const list = await navigator.mediaDevices.enumerateDevices();
      stats.devices = list.filter(d => d.deviceId && d.kind !== "videoinput").map(d => ({
        id: d.deviceId, kind: d.kind, label: d.label
      })).concat((stats.devices || []).filter(d => d.kind === "videoinput"));
      post({ type: "AVATAR_STAGE_DEVICES" });
      if ([selected.input, selected.output].some(id => id && id !== "default" &&
          !stats.devices.some(d => d.id === id))) audio.deviceLost();
      if (ask) deviceWarning = "";
    } catch { deviceWarning = "未能讀取裝置，請核對本機權限"; }
    announce();
  }
  navigator.mediaDevices?.addEventListener("devicechange", () => { if (owns()) void devices(); });
  function announce() {
    clearTimeout(recheckTimer);
    if (!online || !primary) return;
    recheckTimer = setTimeout(beat, 36);
  }
  function lose() {
    primary = false;
    audio.hide();
    stopVisual(true);
    embed("");
    onOwner(false);
  }
  async function beat() {
    if (preview || !online || !mayClaim) return;
    if (posting) {
      queued = true;
      return;
    }
    posting = true;
    try {
      const route = audio.active();
      const r = await send("/api/stage/presence", { claim: true, instanceId: epoch, receivedSeq: lastSeq,
        activeLive: route?.live && !route.checking ? route.cue.cueId : null, stats: {
        ...stats, rigReady, selected, phase: phase(),
        warning: [deviceWarning, stats.warning, rigWarning].filter(Boolean).join(" · ")
      } });
      if (!online) return;
      if (!r.primary) {
        if (!primary && performance.now() < reclaimUntil) return;
        // A second stage remains a silent monitor, even when the first one goes away.
        mayClaim = false;
        if (primary) lose();
        return;
      }
      const newServer = epoch !== r.instanceId;
      if (newServer && primary) lose();
      lastLease = performance.now();
      leaseDeadline = lastLease + r.leaseMs - 350;
      if (!primary) {
        reclaimUntil = 0;
        try { sessionStorage.setItem(primaryTab, "1"); } catch { /* Optional reload aid. */ }
        primary = true;
        epoch = r.instanceId;
        lastSeq = r.seq;
        onOwner(true);
        void devices();
        onRefresh();
      }
    } catch {
      if (primary && !owns()) lose();
    } finally {
      posting = false;
      if (queued) {
        queued = false;
        announce();
      }
    }
  }
  setInterval(() => {
    if (primary && !owns()) lose();
    if (performance.now() - lastLease > 1050) void beat();
  }, 250);

  function release() {
    if (!primary) return;
    lose();
    navigator.sendBeacon("/api/stage/presence", new Blob([JSON.stringify({ stageId, release: true })],
      { type: "application/json" }));
  }
  window.addEventListener("pagehide", () => {
    online = false;
    release();
  });

  async function operator(cue) {
    switch (cue.action) {
      case "dismiss":
        onDismiss(cue.roundId, cue.attempt);
        break;
      case "retry-rig":
        if (!rigReady && mounted) {
          attempts = 0;
          iframe.src = mounted;
          retry();
        } else onRefresh();
        break;
      case "stop-camera":
        config({ mode: cue.mode, stopCamera: true });
        break;
      case "reconnect-camera":
        if (CAMERA_MODES.has(cue.mode)) config({ mode: cue.mode, startCamera: true });
        break;
      case "calibrate":
        if (CAMERA_MODES.has(cue.mode)) config({ mode: cue.mode, calibrate: true });
        break;
      case "refresh-devices":
        await devices(latest?.director?.vcPort !== null);
        break;
      case "set-devices":
        selected = { input: cue.input, output: cue.output, camera: cue.camera };
        stats.voiceDevice = stats.devices?.find(d => d.id === cue.input)?.label || "";
        stats.output = stats.devices?.find(d => d.id === cue.output)?.label || "";
        audio.invalidateCheck();
        deviceWarning = "";
        try { await audio.route(); } catch (err) { deviceWarning = err.message; }
        announce();
        break;
      case "sound-check":
        deviceWarning = "";
        await audio.live(cue, true);
        break;
    }
  }

  function handle(event) {
    let m;
    try { m = JSON.parse(event.data); } catch { return; }
    if (!owns() || m.stageId !== stageId || epoch !== m.instanceId || m.seq <= lastSeq) return;
    lastSeq = m.seq;
    switch (m.type) {
      case "stop":
        audio.cut(m.keepLive);
        if (!(m.keepLive && audio.active()?.live)) stopVisual(!!m.panic);
        if (m.panic) void report(m, audio.quiet() ? "muted" : "mute-failed");
        break;
      case "config":
        if (m.config.noRig) stopVisual(true);
        else config(m.config);
        break;
      case "live-start": void audio.live(m); break;
      case "live-end": audio.endLive(m); break;
      case "play": void audio.play(m); break;
      case "operator": void operator(m); break;
      case "revoke": lose(); break;
    }
  }
  function connect(source) {
    source.addEventListener("connected", () => { online = true; void beat(); });
    source.addEventListener("mc", handle);
    source.addEventListener("error", () => {
      online = false;
      release();
    });
  }

  function sync(view) {
    latest = view;
    if (!owns()) return;
    audio.invalidateCheck(view.avatar?.voiceId);
    if (!view.avatar?.enabled || view.video?.active || view.avatar.slotOverride === "hidden" ||
        ["human", "video"].includes(view.director?.mode)) {
      if (audio.active()) audio.cut();
    }
    if (hidden.has(view.director?.mode)) rigWarning = "";
  }

  return {
    stageId, owns, post, connect, sync, embed, unlock: audio.unlock,
    panic() {
      audio.cut();
      stopVisual(true);
    }
  };
}
