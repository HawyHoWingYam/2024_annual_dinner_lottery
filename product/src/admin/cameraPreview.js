const PREVIEW_CHANNEL = "onigiri.admin.camera-preview.v1";
export const normalizePreviewMode = mode => mode === "video" ? "video" : "skeleton";
const labels = {
  face: "面部", pose: "雙肩", leftHand: "左手", rightHand: "右手", leftFoot: "左腳", rightFoot: "右腳"
};

export function classifyTrackingRegions(mode, tracking, cameraActive) {
  const body = mode === "upper" || mode === "full";
  const rearm = Array.isArray(tracking?.rearm) ? tracking.rearm : [];
  const regions = [];
  for (const [id, label] of Object.entries(labels)) {
    if (id.endsWith("Foot") && mode !== "full") continue;
    let state = "unused";
    if (id === "face" || body) {
      if (cameraActive && (rearm.includes("frame") || rearm.includes(id))) state = "latched";
      else state = cameraActive && tracking?.[id] === true ? "ok" : "stale";
    }
    regions.push({ id, label, state });
  }
  const latched = regions.some(r => r.state === "latched");
  const recalibrateRequired = Boolean(
    cameraActive && (
      tracking?.recalibrateRequired === true ||
      (typeof tracking?.warning === "string" && tracking.warning.split(",").includes("recalibrate-required"))
    )
  );
  const missing = regions.filter(r => r.state === "stale");
  const feetMissing = missing.filter(r => r.id.endsWith("Foot"));
  const hands = missing.filter(r => r.id.endsWith("Hand")).map(r => r.label);
  let hint;
  if (!cameraActive) hint = "鏡頭未啟動，請先切到「面捕 / 上半身 / 全身」模式";
  else if (latched) hint = "追蹤已鎖定（離開鏡頭超過 1.5 秒），請按「重連鏡頭」恢復";
  else if (missing.some(r => r.id === "face")) hint = "未偵測到面部，請面向鏡頭並確保光線充足";
  else if (missing.some(r => r.id === "pose")) hint = "未偵測到雙肩，請稍微坐遠一點讓肩膀入鏡";
  else if (feetMissing.length && (recalibrateRequired || !hands.length)) hint = "未偵測到" + feetMissing.map(r => r.label).join("／") + "，請稍微站遠一點讓雙腳入鏡";
  else if (recalibrateRequired) hint = "鏡頭畫面比例已變更，請按「校正姿勢」重設正面基準";
  else if (hands.length) hint = "未偵測到" + hands.join("／") + "，揮手時請將手掌舉入鏡頭畫面內";
  else hint = "追蹤正常 · 可按「校正姿勢」設為正面基準";
  return { regions, hint, latched, recalibrateRequired };
}

export function createCameraPreviewController({
  canvas, onStatus = () => {},
  createChannel = name => new BroadcastChannel(name),
  decodeBitmap = blob => createImageBitmap(blob),
  createToken = () => crypto.randomUUID(),
  setInterval = globalThis.setInterval, clearInterval = globalThis.clearInterval, now = Date.now
}) {
  let channel, heartbeatTimer, staleTimer, lastFrame;
  let token = "";
  let previewMode = "skeleton";
  let epoch = 0;
  let cameraActive = true;
  let available = true;
  let decoding = false;

  function clear() {
    epoch++;
    decoding = false;
    lastFrame = undefined;
    try {
      const ctx = canvas?.getContext?.("2d");
      ctx?.clearRect?.(0, 0, canvas.width, canvas.height);
      if (typeof ctx?.fillRect === "function") {
        ctx.fillStyle = "#000000";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
    } catch {}
  }
  function waiting(reason) {
    clear();
    onStatus({ enabled: true, receiving: false, reason, previewMode });
  }
  function heartbeat() {
    channel.postMessage({ type: "preview-heartbeat", enabled: true, token, previewMode });
  }
  function unsubscribe(target = channel) {
    const activeToken = token;
    token = "";
    clearInterval(heartbeatTimer);
    clearInterval(staleTimer);
    heartbeatTimer = staleTimer = undefined;
    if (activeToken && target) {
      try {
        target.postMessage({ type: "preview-heartbeat", enabled: false, token: activeToken });
      } catch {}
    }
  }
  function subscribe() {
    token = createToken();
    heartbeat();
    heartbeatTimer = setInterval(() => {
      try { heartbeat(); } catch { stop("unsupported"); }
    }, 900);
    staleTimer = setInterval(() => {
      if (lastFrame !== undefined && now() - lastFrame >= 2500) waiting("waiting");
    }, 250);
  }
  function stop(reason = "closed") {
    const wasVideo = previewMode === "video";
    previewMode = "skeleton";
    if (!channel) {
      if (wasVideo) {
        clear();
        onStatus({ enabled: false, receiving: false, reason, previewMode });
      }
      return;
    }
    const activeChannel = channel;
    channel = null;
    unsubscribe(activeChannel);
    try { activeChannel.onmessage = null; } catch {}
    try { activeChannel.close(); } catch {}
    clear();
    onStatus({ enabled: false, receiving: false, reason, previewMode });
  }
  function setPreviewMode(mode) {
    const next = normalizePreviewMode(mode);
    if (next === previewMode) return previewMode;
    previewMode = next;
    clear();
    if (channel && cameraActive && available) {
      unsubscribe();
      try { subscribe(); } catch { stop("unsupported"); return previewMode; }
      onStatus({ enabled: true, receiving: false, reason: "waiting", previewMode });
    } else {
      onStatus({ enabled: Boolean(channel), receiving: false, reason: channel ? "inactive" : "closed", previewMode });
    }
    return previewMode;
  }
  async function receive({ data: msg }) {
    if (!token || msg?.token !== token) return;
    if (msg.type === "preview-stopped") {
      if (["stopped", "replaced", "pagehide"].includes(msg.reason)) return stop(msg.reason);
      if (previewMode === "video") {
        // Retire the raw token now. Only the next scheduled heartbeat may renew.
        previewMode = "skeleton";
        try { token = createToken(); } catch { return stop("unsupported"); }
      }
      return waiting(msg.reason);
    }
    if (previewMode === "skeleton" && msg.tracking?.previewMode === "video") return;
    if (msg.type !== "preview-frame" || decoding || !(msg.bytes instanceof ArrayBuffer) ||
        !msg.bytes.byteLength || msg.bytes.byteLength > 262144) return;

    const session = epoch;
    const receivedAt = now();
    decoding = true;
    let bitmap;
    try {
      bitmap = await decodeBitmap(new Blob([msg.bytes], { type: "image/jpeg" }));
      if (session !== epoch || now() - receivedAt >= 2500) return;
      const context = canvas?.getContext?.("2d");
      if (!context) throw new Error("Canvas unavailable");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      lastFrame = receivedAt;
      onStatus({ enabled: true, receiving: true, tracking: msg.tracking, previewMode });
    } catch {
      if (session === epoch) waiting("decode-error");
    } finally {
      bitmap?.close();
      if (session === epoch) decoding = false;
    }
  }
  function start() {
    if (channel || !available) return;
    try {
      channel = createChannel(PREVIEW_CHANNEL);
      channel.onmessage = receive;
      if (cameraActive) subscribe();
      waiting(cameraActive ? "waiting" : "inactive");
    } catch {
      if (channel) stop("unsupported");
      else onStatus({ enabled: false, receiving: false, reason: "unsupported", previewMode });
    }
  }
  function syncContext({ cameraActive: active, panic, connected }) {
    available = connected && !panic;
    const changed = cameraActive !== active;
    cameraActive = active;
    if (!available) return stop("stopped");
    if (!active && previewMode === "video") {
      previewMode = "skeleton";
      if (channel) unsubscribe();
      clear();
      onStatus({ enabled: Boolean(channel), receiving: false, reason: "inactive", previewMode });
      return;
    }
    if (!channel || !changed) return;
    if (active) {
      try { subscribe(); } catch { return stop("unsupported"); }
    } else unsubscribe();
    waiting(active ? "waiting" : "inactive");
  }
  return { start, stop, syncContext, setPreviewMode, getPreviewMode: () => previewMode };
}
