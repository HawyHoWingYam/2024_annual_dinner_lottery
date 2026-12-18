import { createMcAudio } from "./mcAudio";
const { presentationKeyframes } = require("./introduce.cjs");

const PA_ROUTE_ERRORS = Object.freeze({
  NotAllowedError: "未授權切換播音輸出裝置，請在主投影核對瀏覽器權限",
  NotFoundError: "找不到所選播音輸出裝置，請重新掃描裝置",
  NotReadableError: "無法啟用所選播音輸出裝置，請檢查是否被其他程式佔用",
  AbortError: "切換播音輸出裝置已中斷，請再試一次",
  InvalidStateError: "播音輸出裝置狀態未就緒，請先在主投影啟用音訊再重試"
});

function formatPaRouteError(err) {
  if (err && typeof err.name === "string" && Object.hasOwn(PA_ROUTE_ERRORS, err.name)) {
    return PA_ROUTE_ERRORS[err.name];
  }
  if (typeof err?.message === "string" && /\p{Script=Han}/u.test(err.message)) return err.message.trim();
  return "切換播音輸出裝置失敗，請核對裝置及權限";
}

const RECONNECTING_WARNING = "角色連線中斷，正在自動重連";
const CAMERA_MODES = new Set(["face", "upper", "full"]);
const PREVIEW_CHANNEL = "onigiri.admin.camera-preview.v1";
const hidden = new Set(["audio", "video", "human"]);

const EMPTY_CUES = { activeGesture: "", activeGestureLabel: "", activeFaceCue: "", activeFaceCueLabel: "" };
const trackingMetrics = ["fps", "frameAgeMs", "dropped", "faceAgeMs", "poseAgeMs", "leftHandAgeMs",
  "rightHandAgeMs", "leftFootAgeMs", "rightFootAgeMs", "faceFps", "poseFps", "handFps"];
const regions = ["face", "pose", "leftHand", "rightHand", "leftFoot", "rightFoot"];
const boundedText = (value, limit = 160) => typeof value === "string"
  ? value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, limit) : "";

function sanitizeTrackingTelemetry(tr, cameraActive) {
  const result = { ...EMPTY_CUES,
    previewMode: cameraActive ? (tr.previewMode === "video" ? "video" : "skeleton") : "",
    autoGestureSwap: cameraActive && typeof tr.autoGestureSwap === "boolean" ? tr.autoGestureSwap : undefined,
    micLocked: cameraActive && typeof tr.micLocked === "boolean" ? tr.micLocked : undefined
  };
  if (cameraActive && tr.active !== false && !(Number.isFinite(tr.frameAgeMs) && tr.frameAgeMs > 1500)) {
    for (const key of ["activeGesture", "activeFaceCue"]) {
      const id = tr[key];
      if (typeof id !== "string" || !/^[a-z0-9_-]{1,40}$/i.test(id)) continue;
      result[key] = id;
      result[key + "Label"] = boundedText(tr[key + "Label"], 48);
    }
  }
  return result;
}

function sanitizeTracking(tr) {
  const safe = { warning: boundedText(tr.warning), mode: CAMERA_MODES.has(tr.mode) ? tr.mode : "" };
  for (const key of trackingMetrics) if (Number.isFinite(tr[key])) safe[key] = tr[key];
  for (const key of [...regions, "active", "recalibrateRequired"]) {
    if (typeof tr[key] === "boolean") safe[key] = tr[key];
  }
  if (Array.isArray(tr.rearm)) safe.rearm = ["frame", ...regions].filter(key => tr.rearm.includes(key));
  for (const key of ["face", "hand", "pose"]) {
    const value = tr.delegates?.[key];
    if (value === "GPU" || value === "CPU") (safe.delegates ??= {})[key] = value;
  }
  if (["GPU", "CPU"].includes(tr.requestedDelegate)) safe.requestedDelegate = tr.requestedDelegate;
  return safe;
}

const { frameMeter } = require("./frameMeter.cjs");

export function createProjection({ iframe, onOwner, onRig, onRefresh, onDismiss, onTakeoverState, onPanic, isVideoQuiet = () => true, audioUnlocked, phase,
  panicTimeoutMs = 4500, awardSyncTimeoutMs = 2500 }) {
  const stageId = crypto.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2));
  const preview = new URLSearchParams(location.search).has("preview");
  const MANUAL_CLAIM_WINDOW_MS = 6000;
  let primary = false;
  let epoch = "";
  let online = false;
  let destroyed = false;
  const sources = new Set();
  let panicTimer, finishPanicWait;
  let lastSeq = 0;
  let localSeq = 0;
  let lastLease = 0;
  let leaseDeadline = 0;
  let leaseTimer, leaseId = null, revokeGen = 0;
  let pendingAwardPlay = null, playGateGen = 0;
  let posting = false;
  let queued = false;
  let mayClaim = !preview;
  let manualClaimUntilWall = 0;
  let manualClaimUntilPerf = 0;
  let manualClaimStartedAtWall = 0;
  let lastManualClaimBeatAt = 0;
  let manualClaimState = "idle";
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
  let selected = { output: "", camera: "" };
  let isPanicked = false;
  let resumeAudio = false;
  let panicWatermark = null;
  let localPanicPending = false;
  let mounted = "";
  let frameLoaded = false;
  let rigReady = false;
  let stageInstance;
  let renderPaused = false;
  let lastRender = 0;
  let renderStalled = false;
  const retired = new Set();
  let attempts = 0;
  let probeTimer;
  let recheckTimer;
  let cameraConfig = null;
  // Server sequence numbers order choices against the original play request,
  // not the eventual completion of fetch/decode.
  let faceSeq = 0;
  let poseSeq = 0;
  let lastVisual = {};
  let rigWarning = "";
  let preloadRequest = 0;
  let preloadTimer;
  let deviceWarning = "";
  let activeVisual;
  let rejoinCue;
  const stats = { audioReady: false, silent: true, cameraActive: false };
  function owns() {
    if (primary && performance.now() >= leaseDeadline) lose();
    return primary && online;
  }
  function armLeaseTimer() {
    if (destroyed) return;
    clearTimeout(leaseTimer);
    let armed = false;
    const armedAt = performance.now();
    leaseTimer = setTimeout(() => {
      if (!armed || !owns()) return;
      if (performance.now() > armedAt) armLeaseTimer();
    }, Math.max(0, Math.ceil(leaseDeadline - armedAt)));
    armed = true;
  }
  const audio = createMcAudio({
    report, frame, isOutput: owns, audioUnlocked,
    selected: () => selected,
    status: info => { Object.assign(stats, info); announce(); }
  });
  // The current meter schedules its own frames and returns no disposer.
  let meterFrame, meterReset;
  const stopMeter = frameMeter(stats, announce, {
    get hidden() { return document.hidden; },
    addEventListener(type, listener) {
      meterReset = listener;
      document.addEventListener(type, listener);
    },
    removeEventListener(type, listener) {
      document.removeEventListener?.(type, listener);
    }
  }, callback => {
    if (!destroyed) meterFrame = requestAnimationFrame(callback);
    return meterFrame;
  });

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
    const attempts = event === "started" ? 2 : 1;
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
    if (payload.type === "AVATAR_RENDER_PAUSE") {
      renderPaused = !!payload.paused;
      lastRender = performance.now();
    }
    // Discovery probes address the current document. Camera, acting and
    // speech commands can only reach the instance we actually configured.
    const probe = payload.type === "AVATAR_STAGE_PING" || payload.type === "AVATAR_STAGE_RETRY";
    iframe.contentWindow.postMessage(stageInstance && !probe ? { ...payload, stageInstance } : payload,
      new URL(mounted).origin);
  }
  // Keep the local preview separate from presence, renderer stats and public output.
  let previewChannel;
  let previewToken = "";
  let previewMode = "skeleton";
  let lastTrackingAt;
  function clearTracking() {
    lastTrackingAt = undefined;
    Object.assign(stats, { cameraActive: false }, sanitizeTrackingTelemetry({}, false));
  }
  let previewExpiry;
  const canPreview = () => owns() && rigReady && stats.cameraActive && !isPanicked && latest?.avatar?.enabled !== false;
  function stopPreview(reason) {
    clearTimeout(previewExpiry);
    previewMode = "skeleton";
    if (!previewToken) return;
    const token = previewToken;
    previewToken = "";
    post({ type: "AVATAR_STAGE_PREVIEW", enabled: false, token: "" });
    previewChannel?.postMessage({ type: "preview-stopped", token, reason });
  }
  function previewHeartbeat({ data }) {
    if (data?.type !== "preview-heartbeat") return;
    const { enabled, token } = data;
    if (enabled === false) {
      if (typeof token === "string" && token.length > 0 && token === previewToken) stopPreview("closed");
      return;
    }
    if (enabled !== true || typeof token !== "string" || token.length < 8 || token.length > 128 || !canPreview()) return;
    if (previewToken && token !== previewToken) stopPreview("replaced");
    previewToken = token;
    previewMode = data.previewMode === "video" ? "video" : "skeleton";
    clearTimeout(previewExpiry);
    previewExpiry = setTimeout(() => stopPreview("expired"), 2200);
    post({ type: "AVATAR_STAGE_PREVIEW", enabled: true, token, previewMode });
  }
  if (typeof BroadcastChannel !== "undefined") {
    try {
      previewChannel = new BroadcastChannel(PREVIEW_CHANNEL);
      previewChannel.onmessage = previewHeartbeat;
    } catch { /* Local messaging may be unavailable in a restricted browser. */ }
  }

  function directedFrames(visual) {
    return presentationKeyframes(visual, iframe, CAMERA_MODES.has(visual.mode || latest?.director?.mode));
  }
  function beginVisual(cue, phrase) {
    const protectedLine = cue.nameReading || cue.silent;
    // The operator has already started (or finished) a newer gesture. Join
    // its mouth clock without clearing that gesture or playing it twice.
    if (!protectedLine && poseSeq > cue.seq) return { rejoin: true };
    const keepFace = !protectedLine && faceSeq > cue.seq;
    if (!keepFace) {
      lastVisual.personality = cue.personality;
      lastVisual.emotion = cue.emotion;
      delete lastVisual.expression;
    }
    // Restore neutral reading hands after a WebGL outage, clearing temporary props.
    if (cue.nameReading) lastVisual.props = cue.props;
    else delete lastVisual.props;
    if (!rigReady) return;
    // A newer face also cancels the redraw's concern animation. Without
    // that animation, Studio has no timed release for its sweat drop.
    const props = keepFace && phrase?.question?.prop
      ? { ...cue.props, [phrase.question.prop]: false } : cue.props;
    return {
      ...(!keepFace && { personality: cue.personality, emotion: cue.emotion, expression: cue.expression }),
      motionPreset: cue.motionPreset, props, keyframes: phrase?.frames || directedFrames(cue),
      ...(!keepFace && { question: phrase?.question })
    };
  }
  function frame(cue, status, timeMs, durationMs, level, phrase) {
    if (cue === rejoinCue && status !== "playing") rejoinCue = null;
    if (!owns() || cue.noRig) return;
    const acting = status === "started" ? beginVisual(cue, phrase) : null;
    if (!rigReady) return;
    // A lost WebGL context or stalled visual feed clears Studio's cue.
    // Rejoin on the next *actual* sample of this same audio route. Never
    // replay sound, restore a gesture, request a device or send an audio ACK.
    const rejoin = status === "playing" && cue === rejoinCue && audio.active()?.cue === cue;
    if (rejoin) {
      rejoinCue = null;
      status = "started";
    }
    if (status === "started") activeVisual = { seq: ++localSeq, cueId: cue.cueId };
    if (!activeVisual || activeVisual.cueId !== cue.cueId) return;
    const isName = !!cue.nameReading;
    const rawSegments = (rejoin ? audio.active()?.motion : phrase)?.segments || cue.segments;
    const segments = isName && Array.isArray(rawSegments)
      ? rawSegments.map(seg => ({
          lang: seg.lang,
          startMs: seg.startMs,
          endMs: seg.endMs,
          text: "",
          ...(Array.isArray(seg.visemes) && seg.visemes.length > 0
            ? { visemes: seg.visemes.map(({ startMs, endMs, viseme }) => ({ startMs, endMs, viseme })) }
            : {})
        }))
      : rawSegments;
    const start = status === "started" ? {
      text: isName || cue.blankNameSpeechText ? "" : (cue.text || ""),
      silent: !!cue.silent, nameReading: isName,
      // A replacement renderer may rejoin the current mouth clock. Do not
      // start its gesture again or send a second playback acknowledgement.
      segments,
      ...(rejoin ? { rejoin: true } : acting)
    } : {};
    post({ type: "AVATAR_AUDIO_FRAME", ...activeVisual, ...start, status, timeMs, durationMs, level });
    if (status !== "started" && status !== "playing") activeVisual = null;
  }
  function stopVisual(stopCamera, { panic = false } = {}) {
    if (stopCamera) stopPreview("stopped");
    activeVisual = null;
    rejoinCue = null;
    cameraConfig = null;
    faceSeq = poseSeq = 0;
    lastVisual = {};
    post({ type: "AVATAR_STAGE_STOP", seq: ++localSeq, stopCamera, ...(panic ? { panic: true } : {}) });
    if (stopCamera) clearTracking();
  }
  function config(data, seq) {
    const { startCamera, stopCamera, calibrate, mappingOnly, ...visual } = data;
    for (const key of ["autoGestureSwap", "micLocked"]) {
      if ((seq || mappingOnly) && typeof visual[key] === "boolean") lastVisual[key] = visual[key];
    }
    // Mapping changes do not participate in the ordering of speech, face or pose.
    if (mappingOnly === true) {
      if (owns() && rigReady) post({
        type: "AVATAR_STAGE_CONFIG", seq: ++localSeq, mode: visual.mode || latest?.director?.mode || "auto",
        autoGestureSwap: lastVisual.autoGestureSwap, micLocked: lastVisual.micLocked
      });
      return;
    }
    if (seq) {
      // Keep only durable choices for READY. A nod, wave or wink issued
      // while the renderer is absent must not start when it returns.
      const transient = visual.motionPreset || visual.keyframes?.length;
      const { mode, personality, emotion, expression } = visual;
      Object.assign(lastVisual, { mode, personality, emotion });
      for (const key of ["leftEye", "rightEye", "mouth"]) {
        if (Object.hasOwn(visual, key)) lastVisual[key] = visual[key] ?? "inherit";
      }
      faceSeq = seq;
      if (!transient && expression !== "amused") lastVisual.expression = expression;
      else delete lastVisual.expression;
      if (visual.replaceGesture && (rigReady || !transient)) {
        poseSeq = seq;
        if (transient) delete lastVisual.props;
        else lastVisual.props = visual.props;
      }
    }
    if (stopCamera) {
      clearTracking();
      cameraConfig = null;
      stopPreview("stopped");
    }
    if (startCamera && !rigReady) cameraConfig = { mode: data.mode, until: performance.now() + 5500 };
    if (!owns()) return;
    if (!rigReady) {
      if (stopCamera) {
        post({ mode: visual.mode || latest?.director?.mode || "manual",
          type: "AVATAR_STAGE_CONFIG", seq: ++localSeq, stopCamera: true });
        announce();
      }
      return;
    }
    if (visual.keyframes || visual.motionPreset) visual.keyframes = directedFrames(visual);
    post({ ...visual, type: "AVATAR_STAGE_CONFIG", seq: ++localSeq, startCamera, stopCamera,
      calibrate, deviceId: selected.camera || undefined });
  }
  function finishPreload(state = "") {
    clearTimeout(preloadTimer);
    preloadRequest = 0;
    stats.trackerPreload = state;
  }
  function markRig(value, message = "") {
    if (!value) {
      stopPreview("renderer-lost");
      finishPreload();
    }
    const change = value !== rigReady;
    rigWarning = message;
    rigReady = value;
    if (change) onRig(value);
    announce();
  }
  function forgetInstance() {
    if (!stageInstance) return;
    retired.add(stageInstance);
    if (retired.size > 12) retired.delete(retired.values().next().value);
    stageInstance = undefined;
  }
  function loseRenderer(warning) {
    stopPreview("renderer-lost");
    activeVisual = null;
    rejoinCue = null;
    cameraConfig = null;
    // Do not carry old tracking success, timings or a request to open
    // the camera into the next renderer.
    clearTracking();
    Object.assign(stats, { cameraState: "", cameraMode: "",
      cameraWarning: "", cameraFps: null, faceFps: null, handFps: null, poseFps: null, frameAgeMs: null,
      faceAgeMs: null, poseAgeMs: null, leftHandAgeMs: null, rightHandAgeMs: null,
      leftFootAgeMs: null, rightFootAgeMs: null, dropped: null, delegates: null, requestedDelegate: "",
      fps: null, p95: null, p99: null, maxFrame: null, stalls: null });
    markRig(false, warning);
  }
  function ready() {
    if (rigReady || renderStalled) return;
    clearTimeout(probeTimer);
    const d = latest?.director || {};
    if (!owns() || d.noRig || !latest?.avatar?.enabled) return;
    lastRender = performance.now();
    markRig(true);
    const startCamera = !!cameraConfig && cameraConfig.mode === d.mode && cameraConfig.until > performance.now();
    cameraConfig = null;
    const av = latest.avatar;
    config({ mode: d.mode || "auto", autoGestureSwap: d.autoGestureSwap ?? true, micLocked: d.micLocked ?? false,
      leftEye: av.leftEye ?? "inherit", rightEye: av.rightEye ?? "inherit", mouth: av.mouth ?? "inherit",
      personality: d.personality, emotion: d.emotion,
      ...lastVisual, startCamera });
    const item = audio.active();
    if (item && !item.done && !item.cue.silent && !item.cue.noRig &&
        Number.isFinite(item.start)) rejoinCue = item.cue;
  }
  function retry() {
    if (destroyed) return;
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
    stopPreview("unmounted");
    const prev = mounted;
    mounted = url;
    frameLoaded = false;
    forgetInstance();
    finishPreload();
    renderStalled = renderPaused = false;
    clearTimeout(probeTimer);
    rigReady = false;
    activeVisual = null;
    rejoinCue = null;
    attempts = 0;
    clearTracking();
    if (!url && prev) {
      rigWarning = latest?.avatar?.online === false && !latest?.director?.noRig ? "Studio 未連線" : "";
      cameraConfig = null;
      lastVisual = {};
    }
    iframe.src = url || "about:blank";
    if (url) retry();
    announce();
  }
  function onIframeLoad() {
    if (!mounted) return;
    frameLoaded = true;
    post({ type: "AVATAR_STAGE_PING" });
  }
  iframe.addEventListener("load", onIframeLoad);
  function onWindowMessage(event) {
    if (!mounted || event.source !== iframe.contentWindow || event.origin !== new URL(mounted).origin) return;
    const m = event.data;
    if (m?.type === "AVATAR_STAGE_CAMERA_PREVIEW") {
      if (m.protocol === 2 && m.characterId === "onigiri_mc" && m.stageInstance === stageInstance &&
          // Drop late frames without sending any preview traffic from an expired lease.
          performance.now() < leaseDeadline && previewToken && m.token === previewToken && m.bytes instanceof ArrayBuffer &&
          m.bytes.byteLength > 0 && m.bytes.byteLength <= 262144 && canPreview()) {
        if (previewMode === "skeleton" && m.tracking?.previewMode === "video") return;
        const tr = m.tracking || {};
        previewChannel.postMessage({
          type: "preview-frame", token: m.token, width: Number.isFinite(m.width) ? m.width : 0,
          height: Number.isFinite(m.height) ? m.height : 0, mime: "image/jpeg", bytes: m.bytes,
          at: Number.isFinite(m.at) ? m.at : 0,
          tracking: { ...sanitizeTracking(tr), ...sanitizeTrackingTelemetry(tr, true) }
        });
      }
      return;
    }
    if (!m || m.protocol !== 2 || m.role !== "stage_primary" || m.characterId !== "onigiri_mc" || !m.externalAudio) return;
    if (m.stageInstance !== stageInstance) {
      if (typeof m.stageInstance !== "string" || !m.stageInstance || retired.has(m.stageInstance) ||
          !["AVATAR_STAGE_MOUNT", "AVATAR_STAGE_READY"].includes(m.type)) return;
      if (stageInstance || rigReady) {
        loseRenderer("角色重新載入，等候首幀");
        forgetInstance();
      }
      stageInstance = m.stageInstance;
      renderStalled = renderPaused = false;
    }
    frameLoaded = true;
    if (m.type === "AVATAR_STAGE_READY") ready();
    if (m.type === "AVATAR_STAGE_NOT_READY") {
      loseRenderer(m.status === "context-lost" ? "角色畫面中斷，等候首幀" :
        m.status === "unloading" ? "角色重新載入，等候首幀" :
        m.status === "error" && typeof m.detail === "string" && /^[a-z-]{1,40}$/.test(m.detail)
          ? "角色載入失敗（" + m.detail + "）" : "角色載入失敗");
    }
    if (m.type !== "AVATAR_STAGE_STATUS") return;
    if (m.status === "registration-reconnecting") {
      if (rigWarning !== RECONNECTING_WARNING) {
        rigWarning = RECONNECTING_WARNING;
        announce();
      }
    } else if (m.status === "ready" || m.status === "registration-restored") {
      if (rigWarning === RECONNECTING_WARNING) {
        rigWarning = "";
        announce();
      }
    } else if (m.status === "tracker-preload" && preloadRequest && m.request === preloadRequest) {
      finishPreload(["ready", "cancelled"].includes(m.result) ? m.result : "unavailable");
      announce();
    } else if (m.status === "error" && m.detail === "audio-frame-timeout" && activeVisual &&
        m.seq === activeVisual.seq && m.cueId === activeVisual.cueId) {
      const item = audio.active();
      if (item?.cue.cueId === m.cueId && !item.done && !item.cue.silent) {
        activeVisual = null;
        rejoinCue = item.cue;
      }
    } else if (m.status === "camera-devices" && Array.isArray(m.devices)) {
      // Camera identifiers are scoped to the Studio origin.
      stats.devices = (stats.devices || []).filter(d => d.kind !== "videoinput")
        .concat(m.devices.filter(d => d?.kind === "videoinput" && typeof d.id === "string").slice(0, 48)
          .map(d => ({ kind: d.kind, id: d.id.slice(0, 180), label: boundedText(d.label, 80) })));
      announce();
    } else if (m.status === "render") {
      if (!rigReady) return;
      lastRender = performance.now();
      for (const [key, value] of Object.entries({
        fps: m.fps, p95: m.p95Ms, maxFrame: m.maxMs, p99: m.p99Ms, stalls: m.stalls
      })) stats[key] = Number.isFinite(value) ? value : undefined;
    } else if (["camera-error", "camera-started", "camera-stopped", "tracking"].includes(m.status)) {
      if ((!rigReady || isPanicked) && (m.status === "tracking" || m.status === "camera-started")) return;
      if (m.status !== "tracking") {
        finishPreload();
        stats.cameraActive = m.status === "camera-started";
        if (!stats.cameraActive) stopPreview(m.status);
      }
      const tr = sanitizeTracking(m.tracking || {});
      const telemetry = sanitizeTrackingTelemetry(m.tracking || {}, stats.cameraActive);
      const telemetryChanged = Object.keys(telemetry).some(key => telemetry[key] !== stats[key]);
      lastTrackingAt = stats.cameraActive ? performance.now() : undefined;
      const problem = boundedText(m.detail) || tr.warning;
      const changed = stats.cameraWarning !== problem;
      const delegatesPayload = tr.delegates || (m.status === "camera-stopped" ? stats.delegates || null : null);
      const nextRequestedDelegate = tr.requestedDelegate || (m.status === "camera-stopped" ? stats.requestedDelegate || "" : "");
      const delegatesChanged = JSON.stringify(stats.delegates || null) !== JSON.stringify(delegatesPayload) ||
        stats.requestedDelegate !== nextRequestedDelegate;
      Object.assign(stats, {
        ...telemetry, cameraWarning: problem, cameraFps: tr.fps, leftFootAgeMs: tr.leftFootAgeMs, rightFootAgeMs: tr.rightFootAgeMs,
        cameraState: m.status, cameraMode: boundedText(m.mode, 16), frameAgeMs: tr.frameAgeMs, dropped: tr.dropped,
        faceAgeMs: tr.faceAgeMs, poseAgeMs: tr.poseAgeMs, leftHandAgeMs: tr.leftHandAgeMs,
        rightHandAgeMs: tr.rightHandAgeMs, faceFps: tr.faceFps, poseFps: tr.poseFps, handFps: tr.handFps,
        delegates: delegatesPayload, requestedDelegate: nextRequestedDelegate
      });
      if (m.status !== "tracking" || changed || delegatesChanged || telemetryChanged) announce();
    }
  }
  window.addEventListener("message", onWindowMessage);

  async function devices() {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) throw new Error("請用本機瀏覽器");
      const list = await navigator.mediaDevices.enumerateDevices();
      // Only Studio can supply camera IDs valid for its origin.
      stats.devices = list.filter(d => d.deviceId && d.kind === "audiooutput").map(d => ({
        id: d.deviceId, kind: d.kind, label: d.label
      })).concat((stats.devices || []).filter(d => d.kind === "videoinput"));
      post({ type: "AVATAR_STAGE_DEVICES" });
      if (selected.output && selected.output !== "default" &&
          !stats.devices.some(d => d.kind === "audiooutput" && d.id === selected.output)) audio.deviceLost();
      deviceWarning = "";
    } catch { deviceWarning = "未能讀取裝置，請核對本機權限"; }
    announce();
  }
  const onDeviceChange = () => { if (owns()) void devices(); };
  navigator.mediaDevices?.addEventListener("devicechange", onDeviceChange);
  function announce() {
    if (destroyed) return;
    clearTimeout(recheckTimer);
    if (!online || !primary) return;
    recheckTimer = setTimeout(beat, 36);
  }
  function emitTakeoverState() {
    if (typeof onTakeoverState !== "function") return;
    onTakeoverState({
      preview,
      primary: owns(),
      mayClaim,
      claiming: Boolean(manualClaimUntilWall && Date.now() < manualClaimUntilWall && performance.now() < manualClaimUntilPerf),
      state: manualClaimState
    });
  }
  function expireManualClaim() {
    if (!manualClaimUntilWall) return false;
    if (Date.now() >= manualClaimUntilWall || performance.now() >= manualClaimUntilPerf) {
      manualClaimUntilWall = 0;
      manualClaimUntilPerf = 0;
      manualClaimStartedAtWall = 0;
      if (!primary) mayClaim = false;
      manualClaimState = "expired";
      emitTakeoverState();
      return true;
    }
    return false;
  }
  function isManualClaimActive() {
    if (!manualClaimUntilWall) return false;
    return !expireManualClaim();
  }
  function claimPrimary() {
    if (destroyed || preview || owns()) return false;
    const nowWall = Date.now();
    const nowPerf = performance.now();
    manualClaimStartedAtWall = nowWall;
    manualClaimUntilWall = nowWall + MANUAL_CLAIM_WINDOW_MS;
    manualClaimUntilPerf = nowPerf + MANUAL_CLAIM_WINDOW_MS;
    lastManualClaimBeatAt = 0;
    manualClaimState = "claiming";
    mayClaim = true;
    emitTakeoverState();
    if (online) void beat();
    return true;
  }
  function resumeHiddenAudio() {
    if (!resumeAudio || !owns() || isPanicked) return;
    resumeAudio = false;
    audio.unlock();
  }
  function lose() {
    primary = false;
    clearTimeout(leaseTimer);
    leaseDeadline = 0;
    lastLease = 0;
    leaseId = null;
    cancelPendingAwardPlay();
    // hide() also suspends the AudioContext. Only resume previously unlocked audio.
    resumeAudio ||= stats.audioReady;
    audio.hide();
    stopVisual(true);
    embed("");
    onOwner(false);
    emitTakeoverState();
  }
  async function beat() {
    if (destroyed) return;
    expireManualClaim();
    if (preview || !online || !mayClaim) return;
    if (posting) {
      queued = true;
      return;
    }
    const claimingManually = !primary && isManualClaimActive();
    const claimDeadlineWall = claimingManually ? manualClaimUntilWall : 0;
    const claimStartWall = claimingManually ? manualClaimStartedAtWall : 0;
    if (claimingManually) lastManualClaimBeatAt = performance.now();
    posting = true;
    try {
      const timeoutMs = claimingManually
        ? Math.min(1800, Math.max(250, claimDeadlineWall - Date.now()))
        : 1800;
      const genAtSend = revokeGen;
      const sentAt = performance.now();
      if (stats.cameraActive && lastTrackingAt !== undefined && sentAt - lastTrackingAt > 2500) {
        Object.assign(stats, EMPTY_CUES);
      }
      const r = await send("/api/stage/presence", { claim: true, instanceId: epoch, stats: {
        ...stats, rigReady, selected, phase: phase(),
        warning: [document.hidden && "主投影分頁已隱藏，請切回舞台畫面", deviceWarning, stats.warning, rigWarning].filter(Boolean).join(" · ")
      } }, timeoutMs);
      if (!online || revokeGen !== genAtSend) return;
      if (claimingManually && (!manualClaimUntilWall || Date.now() >= claimDeadlineWall)) {
        if (r.primary) {
          void send("/api/stage/presence", { release: true }, 900).catch(() => {});
        }
        expireManualClaim();
        return;
      }
      if (r.primary !== true) {
        if (!primary && (performance.now() < reclaimUntil || isManualClaimActive())) return;
        // A second stage remains a silent monitor, even when the first one goes away.
        mayClaim = false;
        if (primary) lose();
        else emitTakeoverState();
        return;
      }
      const leaseMs = Number(r.leaseMs);
      const computedDeadline = sentAt + leaseMs - 350;
      if (!Number.isFinite(leaseMs) || computedDeadline <= performance.now()) {
        if (primary && performance.now() >= leaseDeadline) lose();
        if (!primary) void send("/api/stage/presence", { release: true }, 900).catch(() => {});
        return;
      }
      const newLease = epoch !== r.instanceId || (r.leaseId != null && leaseId !== r.leaseId);
      if (newLease && primary) lose();
      lastLease = sentAt;
      leaseDeadline = newLease ? computedDeadline : Math.max(leaseDeadline, computedDeadline);
      leaseId = r.leaseId ?? leaseId;
      armLeaseTimer();
      if (!primary) {
        reclaimUntil = 0;
        const wasManual = claimingManually || manualClaimStartedAtWall > 0;
        const delayedTakeover = wasManual && Date.now() - (claimStartWall || manualClaimStartedAtWall) > 400;
        manualClaimUntilWall = 0;
        manualClaimUntilPerf = 0;
        manualClaimStartedAtWall = 0;
        manualClaimState = "idle";
        try { sessionStorage.setItem(primaryTab, "1"); } catch { /* Optional reload aid. */ }
        primary = true;
        if (!isPanicked && latest?.avatar?.enabled !== false && latest?.director?.panicked !== true) {
          audio.clearPanic?.();
          if (!wasManual) resumeHiddenAudio();
        }
        epoch = r.instanceId;
        lastSeq = r.seq;
        onOwner(true, { manualTakeover: wasManual, delayedTakeover });
        emitTakeoverState();
        void devices();
        onRefresh();
      }
    } catch {
      owns();
      expireManualClaim();
    } finally {
      posting = false;
      if (queued) {
        queued = false;
        if (primary || isManualClaimActive()) announce();
      }
    }
  }
  const onVisibilityChange = () => { lastRender = performance.now(); };
  document.addEventListener("visibilitychange", onVisibilityChange);
  let tickTimer = setInterval(() => {
    expireManualClaim();
    if (owns()) checkPendingAwardPlay();
    // Studio sends a render interval every second. Missing four while
    // visibly running is a lost renderer, even if its HTTP service is up.
    if (rigReady && mounted && owns() && !renderPaused && !document.hidden &&
        performance.now() - lastRender > 4500) {
      renderStalled = true;
      // A stalled renderer may still own the device. Keep stop-camera available.
      activeVisual = rejoinCue = cameraConfig = null;
      Object.assign(stats, sanitizeTrackingTelemetry({}, false));
      markRig(false, "未收到角色畫面更新，請手動重試飯糰");
    }
    if (!primary && isManualClaimActive()) {
      if (performance.now() - lastManualClaimBeatAt >= 650) void beat();
    } else if (performance.now() - lastLease > 1050) {
      void beat();
    }
  }, 250);

  function release() {
    revokeGen++;
    if (!primary) return;
    lose();
    navigator?.sendBeacon?.("/api/stage/presence", new Blob([JSON.stringify({ stageId, release: true })],
      { type: "application/json" }));
  }
  function destroy(reason = "pagehide") {
    if (destroyed) return;
    destroyed = true;
    stopPreview(reason);
    online = false;
    mayClaim = false;
    release();
    cancelPendingAwardPlay();
    if (typeof clearInterval === "function") clearInterval(tickTimer);
    tickTimer = null;
    clearTimeout(leaseTimer);
    clearTimeout(previewExpiry);
    clearTimeout(probeTimer);
    clearTimeout(recheckTimer);
    clearTimeout(preloadTimer);
    clearTimeout(panicTimer);
    // Stop waiting locally without aborting a safety command already in flight.
    finishPanicWait?.();
    if (typeof stopMeter === "function") stopMeter();
    if (meterFrame != null) cancelAnimationFrame(meterFrame);
    if (meterReset) document.removeEventListener?.("visibilitychange", meterReset);
    if (previewChannel) {
      previewChannel.onmessage = null;
      previewChannel.close?.();
      previewChannel = null;
    }
    iframe.removeEventListener?.("load", onIframeLoad);
    window.removeEventListener?.("message", onWindowMessage);
    window.removeEventListener?.("pagehide", onPageHide);
    document.removeEventListener?.("visibilitychange", onVisibilityChange);
    navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
    for (const source of sources) {
      source.removeEventListener?.("connected", onConnected);
      source.removeEventListener?.("mc", handle);
      source.removeEventListener?.("error", onSourceError);
    }
    sources.clear();
  }
  const onPageHide = () => destroy("pagehide");
  window.addEventListener("pagehide", onPageHide);

  async function operator(cue) {
    switch (cue.action) {
      case "dismiss":
        onDismiss(cue.roundId, cue.attempt);
        break;
      case "retry-rig":
        if (!rigReady && mounted) {
          attempts = 0;
          forgetInstance();
          renderStalled = renderPaused = frameLoaded = false;
          loseRenderer("角色重新載入，等候首幀");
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
      case "preload-tracking":
        if (!rigReady || audio.active() || stats.cameraActive || preloadRequest) break;
        preloadRequest = ++localSeq;
        stats.trackerPreload = "loading";
        post({ type: "AVATAR_STAGE_PRELOAD", request: preloadRequest });
        preloadTimer = setTimeout(() => { finishPreload("unavailable"); announce(); }, 20000);
        announce();
        break;
      case "refresh-devices":
        await devices();
        break;
      case "set-devices": {
        selected = { output: cue.output || "", camera: cue.camera || "" };
        stats.output = stats.devices?.find(d => d.kind === "audiooutput" && d.id === selected.output)?.label || "";
        deviceWarning = "";
        try { await audio.route(); } catch (err) { deviceWarning = formatPaRouteError(err); }
        announce();
        break;
      }
      case "set-sfx":
        if (typeof cue.sfxMuted === "boolean") audio.setSfxMuted(cue.sfxMuted);
        if (Number.isFinite(cue.sfxVolume)) audio.setSfxVolume(cue.sfxVolume);
        break;
    }
  }

  function confirmPanic(showSeq) {
    if (Number.isSafeInteger(showSeq)) panicWatermark = Math.max(panicWatermark ?? 0, showSeq);
  }

  function enterPanic(showSeq) {
    cancelPendingAwardPlay();
    isPanicked = true;
    confirmPanic(showSeq);
    audio.panicCut();
    stopVisual(true, { panic: true });
    onPanic?.();
  }

  async function panic(submit) {
    // Until the server confirms this stop, no enabled snapshot can prove a restore.
    if (destroyed || localPanicPending) return;
    panicWatermark = null;
    enterPanic();
    if (destroyed || !submit) return;
    localPanicPending = true;
    try {
      const controller = new AbortController();
      const submitPromise = Promise.resolve(submit(controller.signal));
      submitPromise.catch(() => {});
      const timeout = new Promise((resolve, reject) => {
        if (destroyed) return resolve();
        finishPanicWait = resolve;
        let armed = false;
        panicTimer = setTimeout(() => {
          if (!armed) return;
          controller.abort();
          reject(new Error("Panic submission timed out"));
        }, panicTimeoutMs);
        armed = true;
      });
      const result = await Promise.race([submitPromise, timeout]);
      const stopped = result?.state;
      if (result?.ok && stopped?.avatar?.enabled === false) confirmPanic(stopped.showSeq);
    } catch {
      // Stay silenced. Only an authoritative panic followed by restore can release it.
    } finally {
      clearTimeout(panicTimer);
      finishPanicWait = null;
      localPanicPending = false;
      if (!destroyed) onRefresh();
    }
  }

  const REVEAL_PHASES = new Set(["drawing", "animating", "lockout", "holding", "fading"]);
  function isAwardCue(cue) {
    return (typeof cue?.awardRevision === "string" && cue.awardRevision.length > 0) || Number.isInteger(cue?.page);
  }
  function matchesRenderedAward(cue, view) {
    return Boolean(view?.stageMode === "award" && view.award && !REVEAL_PHASES.has(phase?.()) &&
      (!cue.awardRevision || view.awardRevision === cue.awardRevision) &&
      (!Number.isInteger(cue.page) || view.award.page === cue.page) &&
      (!cue.awardSectionId || view.award.sectionId === cue.awardSectionId) &&
      (!cue.awardStep || view.award.step === cue.awardStep));
  }
  function cancelPendingAwardPlay() {
    clearTimeout(pendingAwardPlay?.timer);
    pendingAwardPlay = null;
    playGateGen++;
  }
  function speechBlocked(view) {
    return view?.video?.active || ["human", "video"].includes(view?.director?.mode) ||
      view?.avatar?.slotOverride === "hidden";
  }
  function checkPendingAwardPlay(fromSync = false) {
    if (!pendingAwardPlay) return;
    const { cue, gen, deadline, lastRefreshAt } = pendingAwardPlay;
    const now = performance.now();
    if (now >= deadline) {
      cancelPendingAwardPlay();
      void report(cue, "failed", { detail: "舞台頒獎頁面尚未同步，請核對後重試" });
    } else if (matchesRenderedAward(cue, latest)) {
      clearTimeout(pendingAwardPlay.timer);
      pendingAwardPlay = null;
      // Let the caller finish rendering the award cards before starting audio.
      Promise.resolve().then(() => {
        if (gen === playGateGen && owns() && !isPanicked && !speechBlocked(latest) &&
            matchesRenderedAward(cue, latest)) void audio.play(cue);
      });
    } else if (fromSync && now - lastRefreshAt >= 250) {
      pendingAwardPlay.lastRefreshAt = now;
      onRefresh();
    }
  }
  function play(cue) {
    cancelPendingAwardPlay();
    if (isPanicked) return;
    if (!isAwardCue(cue) || matchesRenderedAward(cue, latest)) {
      void audio.play(cue);
      return;
    }
    const now = performance.now();
    let armed = false;
    const timer = setTimeout(() => {
      if (armed) checkPendingAwardPlay();
    }, awardSyncTimeoutMs);
    armed = true;
    pendingAwardPlay = { cue, gen: playGateGen, deadline: now + awardSyncTimeoutMs, lastRefreshAt: now, timer };
    onRefresh();
  }

  function handle(event) {
    let m;
    try { m = JSON.parse(event.data); } catch { return; }
    if (m.stageId !== stageId || (epoch === m.instanceId && m.seq <= lastSeq)) return;
    if (m.type === "revoke" && (!primary || epoch === m.instanceId)) {
      revokeGen++;
      if (primary) lose();
      return;
    }
    if (!owns() || epoch !== m.instanceId) return;
    lastSeq = m.seq;
    switch (m.type) {
      case "stop":
        cancelPendingAwardPlay();
        if (m.panic) {
          enterPanic(m.showSeq);
          void report(m, audio.quiet() && isVideoQuiet() ? "muted" : "mute-failed");
        } else {
          audio.cut();
          stopVisual(false);
        }
        break;
      case "config":
        if (m.config.noRig) stopVisual(true);
        else config(m.config, m.seq);
        break;
      case "play": play(m); break;
      case "operator": void operator(m); break;
    }
  }
  function onConnected() {
    if (destroyed) return;
    online = true;
    expireManualClaim();
    void beat();
  }
  function onSourceError() {
    online = false;
    expireManualClaim();
    release();
  }
  function connect(source) {
    if (destroyed || sources.has(source)) return;
    sources.add(source);
    source.addEventListener("connected", onConnected);
    source.addEventListener("mc", handle);
    source.addEventListener("error", onSourceError);
  }

  function sync(view) {
    const stopped = view.avatar?.enabled === false || view.director?.panicked === true;
    if (stopped) {
      if (latest?.serverEpoch && view.serverEpoch && latest.serverEpoch !== view.serverEpoch) panicWatermark = null;
      if (!isPanicked || !audio.quiet() || !isVideoQuiet()) enterPanic(view.showSeq);
      else confirmPanic(view.showSeq);
    } else if (isPanicked) {
      if (localPanicPending || panicWatermark === null || view.avatar?.enabled !== true ||
          !Number.isSafeInteger(view.showSeq) || view.showSeq <= panicWatermark) return false;
      isPanicked = false;
      panicWatermark = null;
      audio.clearPanic();
      resumeHiddenAudio();
    }
    latest = view;
    if (!owns()) return;
    if (speechBlocked(view)) cancelPendingAwardPlay();
    else checkPendingAwardPlay(true);
    if (typeof view.director?.sfxMuted === "boolean" && audio.sfxState().muted !== view.director.sfxMuted) {
      audio.setSfxMuted(view.director.sfxMuted);
    }
    if (Number.isFinite(view.director?.sfxVolume) && Math.abs(audio.sfxState().volume - view.director.sfxVolume) > 0.001) {
      audio.setSfxVolume(view.director.sfxVolume);
    }
    if (view.video?.active || ["human", "video"].includes(view.director?.mode)) {
      if (audio.active()) audio.cut();
      audio.stopSfx();
    } else if (view.avatar?.slotOverride === "hidden") {
      if (audio.active()) audio.cut();
    }
    if (hidden.has(view.director?.mode)) rigWarning = "";
  }

  return {
    stageId, preview, owns, post, connect, destroy, sync, embed, claimPrimary, unlock: audio.unlock,
    playSfx: audio.playSfx, stopSfx: audio.stopSfx, sfxState: audio.sfxState,
    panic, panicked: () => isPanicked
  };
}
