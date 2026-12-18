// The inference process listens on loopback, never on the LAN. A returned
// conversion block carries its request number, so a stale stream cannot play.
function normalizeEngineName(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (/^MeanVC2\b/i.test(text)) return "MeanVC2";
  if (/^RVC\b/i.test(text)) return "RVC";
  if (/^LLVC\b/i.test(text)) return "LLVC";
  return "";
}

function deviceError(engineName) {
  const name = normalizeEngineName(engineName);
  return new Error(name
    ? `變聲器未連接，請先啟動本機 ${name} 同測試咪高峰`
    : "變聲器未連接，請先啟動本機變聲服務（MeanVC2/RVC/LLVC）同測試咪高峰");
}

let nextSession = 0;

function stopTracks(stream) {
  try {
    for (const t of stream?.getTracks?.() || []) {
      try { t.stop(); } catch {}
    }
  } catch {}
}

export async function openConvertedInput({
  ctx, cue, input, port, signal, checkOnly, onError, onMetrics, voiceTrim, aecNs = true, engine
}) {
  if (!ctx || ctx.state === "closed") throw new Error("音訊裝置已關閉，請重新啟用音訊");
  let activeEngine = normalizeEngineName(engine || cue?.engine);
  if (port === null) throw new Error("本場未啟用即時變聲");
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("需要本機瀏覽器同 48 kHz 或 44.1 kHz 音訊");
  }
  if (![48000, 44100].includes(ctx.sampleRate)) {
    const detected = Number.isFinite(ctx.sampleRate) ? `（目前 ${ctx.sampleRate} Hz）` : "";
    throw new Error(`需要 48 kHz 或 44.1 kHz 音訊${detected}，請在 Windows 聲音設定將咪高峰或 VB-Audio Virtual Cable 預設格式設為 48000 Hz`);
  }
  if (!input) throw new Error("請先喺後台選擇咪高峰");
  const number = Number(port || 19982);
  if (!Number.isInteger(number) || number < 1024 || number > 65535) throw deviceError(activeEngine);
  const worker = new Worker("/mc-voice-worker.js");
  const sessionId = ++nextSession;
  let track;
  let stream;
  let mic;
  let node;
  let port1, port2;
  let timer;
  let done = false;
  let failOpen;
  let settled = false;
  let firstOutput;
  const primed = new Promise(resolve => { firstOutput = resolve; });
  function close() {
    if (done) return;
    done = true;
    try { clearTimeout(timer); } catch {}
    try { signal?.removeEventListener?.("abort", close); } catch {}
    if (track) {
      try { track.onended = null; } catch {}
      try { track.onmute = null; } catch {}
    }
    stopTracks(stream);
    stream = track = null;
    try { mic?.disconnect?.(); } catch {}
    mic = null;
    if (node) {
      try { node.onprocessorerror = null; } catch {}
      // Leave independent diagnostics listeners on the already started port.
      // They receive the final counter snapshot after the route is cut, even
      // if this session's worker has closed. Never wait for that message.
      try { node.port.onmessage = null; } catch {}
      try { node.port.postMessage("stop"); } catch {}
      try { node.disconnect(); } catch {}
      node = null;
    }
    try { port1?.close?.(); } catch {}
    try { port2?.close?.(); } catch {}
    port1 = port2 = null;
    try { firstOutput(false); } catch {}
    try { worker.onmessage = null; } catch {}
    try { worker.onerror = null; } catch {}
    try { worker.postMessage({ type: "stop" }); } catch {}
    const terminate = () => { try { worker.terminate(); } catch {} };
    try { setTimeout(terminate, 250); } catch { terminate(); }
    if (!settled && failOpen) failOpen(new DOMException("取消接手", "AbortError"));
  }
  function fault(err = deviceError(activeEngine)) {
    if (done) return;
    if (!settled && failOpen) failOpen(err);
    close();
    if (settled) onError?.(err);
  }
  if (signal?.aborted) { close(); throw deviceError(activeEngine); }
  let meta;
  try {
    signal?.addEventListener?.("abort", close, { once: true });
    meta = await new Promise((resolve, reject) => {
      failOpen = reject;
      timer = setTimeout(() => fault(), 4800);
      worker.onerror = () => fault();
      worker.onmessage = e => {
        if (done) return;
        const data = e.data;
        if (data.type === "ready") {
          if (data.sessionId !== sessionId) return fault();
          clearTimeout(timer);
          resolve(data);
        } else if (data.type === "error") fault(new Error(data.detail));
        else if (data.type === "metrics" && data.sessionId === sessionId) onMetrics?.({ vcMs: data.vcMs, vcPeakMs: data.peakMs,
          glitches: data.glitches, maxGapMs: data.maxGapMs, queueDrops: data.queueDrops, reserveMs: data.reserveMs });
      };
      worker.postMessage({
        type: "open", voiceId: cue.voiceId, sessionId, port: number, checkOnly: !!checkOnly,
        ...(activeEngine ? { engine: activeEngine } : {})
      });
    });
    activeEngine = normalizeEngineName(meta.engine) || activeEngine;
    if (done) throw deviceError(activeEngine);
    const enableAecNs = aecNs !== false;
    const acquired = await navigator.mediaDevices.getUserMedia({ video: false, audio: {
      ...(input === "default" ? {} : { deviceId: { exact: input } }),
      channelCount: 1, echoCancellation: enableAecNs, noiseSuppression: enableAecNs, autoGainControl: false
    } });
    // Permission may arrive after close() has already released this session.
    if (done || signal?.aborted) {
      stopTracks(acquired);
      throw new DOMException("取消接手", "AbortError");
    }
    stream = acquired;
    track = stream.getAudioTracks()[0];
    if (!track || track.readyState !== "live" || track.muted) {
      throw new Error("咪高峰未就緒");
    }
    const engineName = String(meta.engine || activeEngine || "LLVC").slice(0, 24);
    const engine = engineName + " · " + String(meta.profile || "CPU").slice(0, 48);
    const profileRevision = meta.profileRevision || "";
    if (checkOnly) {
      settled = true;
      close();
      return { engine, profileRevision, close };
    }
    track.onended = track.onmute = () => fault(new Error("咪高峰失聯，已切斷變聲"));
    const { blockSize } = meta;
    if (!Number.isInteger(blockSize) || blockSize < 80 || blockSize > 3200) throw deviceError(activeEngine);
    mic = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, "onigiri-converter", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 1, channelCountMode: "explicit",
      processorOptions: { blockSize, sessionId, trimDb: voiceTrim?.[cue.voiceId] ?? 0 }
    });
    node.onprocessorerror = () => fault(new Error("音訊處理停止"));
    ({ port1, port2 } = new MessageChannel());
    node.port.onmessage = e => {
      if (e.data === "primed") firstOutput(true);
      if (e.data === "starved") fault(new Error("即時變聲緩衝中斷，請核對服務"));
    };
    worker.postMessage({ type: "link", port: port1 }, [port1]);
    port1 = null;
    node.port.postMessage({ port: port2 }, [port2]);
    port2 = null;
    mic.connect(node);
    settled = true;
    return { engine, profileRevision, converted: node, primed, close };
  } catch (error) {
    close();
    throw error;
  }
}
