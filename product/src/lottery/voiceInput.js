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

export async function openConvertedInput({
  ctx, cue, input, port, signal, checkOnly, onError, onMetrics, voiceTrim, aecNs = true, engine
}) {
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
  let timer;
  let done = false;
  let failOpen;
  let settled = false;
  let firstOutput;
  const primed = new Promise(resolve => { firstOutput = resolve; });
  function close() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", close);
    if (track) track.onended = track.onmute = null;
    stream?.getTracks().forEach(t => t.stop());
    mic?.disconnect();
    if (node) {
      node.onprocessorerror = null;
      // Leave independent diagnostics listeners on the already started port.
      // They receive the final counter snapshot after the route is cut, even
      // if this session's worker has closed. Never wait for that message.
      node.port.onmessage = null;
      node.port.postMessage("stop");
      node.disconnect();
    }
    firstOutput(false);
    worker.onmessage = worker.onerror = null;
    worker.postMessage({ type: "stop" });
    setTimeout(() => worker.terminate(), 250);
    if (!settled && failOpen) failOpen(new DOMException("取消接手", "AbortError"));
  }
  function fault(err = deviceError(activeEngine)) {
    if (done) return;
    if (!settled && failOpen) failOpen(err);
    else onError(err);
    close();
  }
  if (signal.aborted) { close(); throw deviceError(activeEngine); }
  signal.addEventListener("abort", close, { once: true });
  let meta;
  try {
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
        else if (data.type === "metrics" && data.sessionId === sessionId) onMetrics({ vcMs: data.vcMs, vcPeakMs: data.peakMs,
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
    stream = await navigator.mediaDevices.getUserMedia({ video: false, audio: {
      ...(input === "default" ? {} : { deviceId: { exact: input } }),
      channelCount: 1, echoCancellation: enableAecNs, noiseSuppression: enableAecNs, autoGainControl: false
    } });
    track = stream.getAudioTracks()[0];
    if (done || signal.aborted || !track || track.readyState !== "live" || track.muted) {
      stream.getTracks().forEach(t => t.stop());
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
    mic = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, "onigiri-converter", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 1, channelCountMode: "explicit",
      processorOptions: { blockSize, sessionId, trimDb: voiceTrim?.[cue.voiceId] ?? 0 }
    });
    node.onprocessorerror = () => fault(new Error("音訊處理停止"));
    const channel = new MessageChannel();
    node.port.onmessage = e => {
      if (e.data === "primed") firstOutput(true);
      if (e.data === "starved") fault(new Error("即時變聲緩衝中斷，請核對服務"));
    };
    worker.postMessage({ type: "link", port: channel.port1 }, [channel.port1]);
    node.port.postMessage({ port: channel.port2 }, [channel.port2]);
    mic.connect(node);
    settled = true;
    return { engine, profileRevision, converted: node, primed, close };
  } catch (error) {
    close();
    throw error;
  }
}
