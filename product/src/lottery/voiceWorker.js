// Keep PCM and the socket off the rendering thread. This worker receives
// microphone blocks via a MessagePort from the worklet, not via window.
const protocol = "onigiri.llvc.1";
const pending = new Map();
let socket;
let link;
let deadline;
let watchdog;
let seq = 0;
let received = 0;
let size;
let sessionId;
let glitches = 0;
let playout;
let lastStats = 0;
let peakMs = 0;
let lastGlitches = 0;
let lastInput = 0;
let closed = false;

function normalizeEngineName(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (/^MeanVC2\b/i.test(text)) return "MeanVC2";
  if (/^RVC\b/i.test(text)) return "RVC";
  if (/^LLVC\b/i.test(text)) return "LLVC";
  return "";
}

function release(detail) {
  if (closed) return;
  closed = true;
  try { clearTimeout(deadline); } catch {}
  try { clearInterval(watchdog); } catch {}
  deadline = watchdog = undefined;
  pending.clear();
  playout = null;
  if (link) {
    try { link.onmessage = null; } catch {}
    try { link.postMessage("stop"); } catch {}
    try { link.close?.(); } catch {}
    link = null;
  }
  if (socket) {
    try { socket.onmessage = null; } catch {}
    try { socket.onopen = null; } catch {}
    try { socket.onerror = null; } catch {}
    try { socket.onclose = null; } catch {}
    try { socket.close(); } catch {}
    socket = null;
  }
  try { if (detail) postMessage({ type: "error", detail }); } catch {}
  try { self.close(); } catch {}
}
function send({ data }) {
  if (closed) return;
  if (!data || typeof data !== "object") return release("聲音區塊長度不符");
  if (!socket || socket.readyState !== WebSocket.OPEN || pending.size >= 12 ||
      (Number.isFinite(socket.bufferedAmount) && socket.bufferedAmount > (4 + size * 4) * 12)) {
    return release("即時變聲回傳中斷");
  }
  lastInput = performance.now();
  if (data.sessionId !== sessionId) return release("變聲串流已更換");
  const { buffer, underruns, ...counters } = data;
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== size * 4) return release("聲音區塊長度不符");
  const raw = new Float32Array(buffer);
  const dry = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const s = raw[i];
    dry[i] = Number.isFinite(s) ? (s > 1 ? 1 : s < -1 ? -1 : s) : 0;
  }
  const bytes = new Uint8Array(4 + size * 4);
  new DataView(bytes.buffer).setUint32(0, ++seq, true);
  bytes.set(new Uint8Array(dry.buffer), 4);
  pending.set(seq, { at: lastInput, dry });
  glitches = underruns;
  // Do not retain the microphone buffer in the telemetry or forward it to
  // the page. Only the last snapshot is needed at the normal 1 Hz cadence.
  playout = counters;
  try { socket.send(bytes); } catch { return release("即時變聲回傳中斷"); }
}

function receive({ data }) {
  if (closed) return;
  if (!link) return release("變聲串流未就緒");
  if (!(data instanceof ArrayBuffer) || data.byteLength !== 4 + size * 4) return release("變聲回傳格式錯誤");
  const index = new DataView(data).getUint32(0, true);
  if (++received !== index || !pending.has(index)) return release("變聲回傳次序錯誤");
  const now = performance.now();
  const { at, dry } = pending.get(index);
  const latency = now - at;
  pending.delete(index);
  const converted = data.slice(4);
  const samples = new Float32Array(converted);
  if (samples.some(x => x !== 0) && samples.every((x, i) => x === dry[i])) {
    return release("變聲器回傳未經處理訊號，已截斷");
  }
  if (latency > 320) return release("變聲回傳超時");
  if (samples.some(x => !Number.isFinite(x) || Math.abs(x) > 1.01)) return release("變聲音量無效");
  try { link.postMessage(converted, [converted]); } catch { return release("變聲串流已中斷"); }
  peakMs = Math.max(peakMs, latency);
  if (!lastStats || now - lastStats > 1000 || lastGlitches !== glitches) {
    lastStats = now;
    lastGlitches = glitches;
    postMessage({ type: "metrics", vcMs: latency, peakMs, glitches, ...playout });
    peakMs = 0;
  }
}

onmessage = ({ data }) => {
  if (!data || typeof data !== "object") return;
  if (data.type === "link" && (closed || !size || link || !data.port)) {
    try { data.port?.close?.(); } catch {}
    return;
  }
  if (closed) return;
  if (data.type === "stop") return release();
  if (data.type === "open" && !socket) {
    const { port, voiceId, checkOnly } = data;
    let activeEngine = normalizeEngineName(data.engine);
    sessionId = data.sessionId;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return release("本機變聲服務埠無效");
    const fail = () => release(activeEngine
      ? `變聲器未連接，請啟動本機 ${activeEngine} 並測試咪高峰`
      : "變聲器未連接，請啟動本機變聲服務（MeanVC2/RVC/LLVC）並測試咪高峰");
    try {
      socket = new WebSocket("ws://127.0.0.1:" + port + "/convert", protocol);
    } catch { return fail(); }
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      if (closed) return;
      try { socket.send(JSON.stringify({ voiceId, checkOnly })); } catch { fail(); }
    };
    socket.onclose = socket.onerror = fail;
    deadline = setTimeout(fail, 4500);
    socket.onmessage = e => {
      if (closed) return;
      let m;
      try { m = JSON.parse(e.data); } catch { return fail(); }
      const ALLOWED_ENGINES = ["LLVC", "MeanVC2", "RVC"];
      if (!m || !ALLOWED_ENGINES.includes(m.engine) || m.voiceId !== voiceId || !m.ready ||
          m.sampleRate !== 16000 || !Number.isInteger(m.blockSize) ||
          m.blockSize < 80 || m.blockSize > 3200 || socket.protocol !== protocol) {
        return release("無對應聲線，或模型未通過自檢");
      }
      activeEngine = m.engine;
      clearTimeout(deadline);
      size = m.blockSize;
      socket.onmessage = receive;
      postMessage({
        type: "ready", sessionId, blockSize: size,
        engine: m.engine,
        profileRevision: typeof m.profileRevision === "string" && /^[a-f0-9]{16,64}$/i.test(m.profileRevision)
          ? m.profileRevision.toLowerCase() : "",
        profile: String(m.profile || "CPU").slice(0, 48)
      });
    };
  }
  if (data.type === "link" && size) {
    link = data.port;
    link.onmessage = send;
    lastInput = performance.now();
    watchdog = setInterval(() => {
      const now = performance.now();
      if (now - lastInput > 700 || (pending.size && now - pending.values().next().value.at > 350)) {
        release("變聲器停止回應，已停聲");
      }
    }, 100);
  }
};
