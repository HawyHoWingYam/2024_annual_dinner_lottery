// Playwright installs this probe only on the isolated projection and its Studio
// frame. Keep the callbacks small. Drain raw intervals at the Python sample rate.
() => {
  if (window.soak) return;
  const topPage = window.parent === window;
  const routes = new Set();
  let running = false, request, firstMs, last, lastWall, started, data;
  const empty = () => ({frames:[], presence:[], tracking:[], renders:[], changes:[], worker:[], routes:[], worklet:[]});
  data = empty();
  function tick(t) {
    if (!running) return;
    if (last !== undefined) data.frames.push(Math.round((t-last)*1000)/1000);
    else firstMs = Math.round(performance.now()-started);
    last = t;
    lastWall = performance.now();
    request = requestAnimationFrame(tick);
  }
  document.addEventListener("visibilitychange", () => {
    if (running) data.changes.push({ms:Date.now(), hidden:document.hidden});
  });
  addEventListener("message", event => {
    const m = event.data;
    if (!m) return;
    if (!topPage) {
      if (event.source === parent && m.type === "AVATAR_STAGE_CONFIG" && m.mode)
        data.changes.push({ms:Date.now(), mode:m.mode});
      return;
    }
    if (m.type !== "AVATAR_STAGE_STATUS" && m.type !== "AVATAR_STAGE_NOT_READY") return;
    if (event.source !== document.querySelector("#avatarIframe")?.contentWindow) return;
    if (m.type === "AVATAR_STAGE_STATUS" && m.status === "tracking" && m.tracking)
      data.tracking.push({ms:Date.now(), ...m.tracking});
    if (m.type === "AVATAR_STAGE_STATUS" && m.status === "render")
      data.renders.push({ms:Date.now(), mode:m.mode, fps:m.fps, p95:m.p95Ms, p99:m.p99Ms,
        max:m.maxMs, stalls:m.stalls, drawP95Ms:m.drawP95Ms, width:m.width, height:m.height});
    if (["camera-started","camera-stopped"].includes(m.status))
      data.changes.push({ms:Date.now(), camera:m.status, mode:m.mode});
    if (m.type === "AVATAR_STAGE_NOT_READY" || m.status === "camera-error")
      data.changes.push({ms:Date.now(), fault:m.status || m.type});
  });
  if (topPage) {
    // A lease can expire while rAF and audio look normal. Record timestamps,
    // not request/response bodies, even on an interrupted measurement.
    document.querySelector("#avatarIframe")?.addEventListener("load", () => {
      if (running) data.changes.push({ms:Date.now(), fault:"character frame reloaded"});
    });
    new PerformanceObserver(entries => {
      if (!running) return;
      for (const e of entries.getEntries()) {
        if (e.initiatorType !== "fetch" || new URL(e.name).pathname !== "/api/stage/presence") continue;
        const at = performance.timeOrigin + e.startTime;
        data.presence.push({ms:Math.round(at), end:Math.round(at + e.duration),
          durationMs:Math.round(e.duration), status:e.responseStatus ?? null});
      }
    }).observe({type:"resource"});
    // The production MC graph connects both converted input and file playback
    // to one limiter. Observe actual connections in addition to the SSE acks.
    const {connect, disconnect} = AudioNode.prototype;
    const contexts = new WeakMap();
    let nextContext = 0;
    function playout(ctx) {
      if (!ctx || !ctx.playoutStats) return null;
      if (!contexts.has(ctx)) contexts.set(ctx, ++nextContext);
      const p = ctx.playoutStats;
      return {context:contexts.get(ctx), fallbackMs:p.fallbackFramesDuration,
        fallbackEvents:p.fallbackFramesEvents, totalMs:p.totalFramesDuration};
    }
    function route(action, source) {
      data.routes.push({ms:Date.now(), action, count:routes.size, playout:playout(source.context),
                        kind:source instanceof AudioWorkletNode ? "live" : "clip"});
    }
    AudioNode.prototype.connect = function(dest, ...args) {
      const result = connect.call(this, dest, ...args);
      if (dest instanceof DynamicsCompressorNode) {
        routes.add(this);
        route("connect", this);
        if (this instanceof AudioWorkletNode) {
          const ctx = this.context;
          this.port.addEventListener("message", ({data:m}) => {
            if (m?.type !== "playout") return;
            const now = Date.now();
            // Align worklet frames with operator and camera event stamps.
            // Only counters reach the probe, never an audio buffer.
            const out = {ms:now, reason:m.reason, final:m.final === true};
            for (const key of ["sessionId","clockFrame","sampleRate","glitches","maxGapMs","queueDrops",
                  "reserveMs","startupLateMs","totalGapMs","gapCount","sentSeq","sentFrame","receivedSeq",
                  "receivedFrame","maxTripMs","lastGapStartFrame","lastGapEndFrame","firstPlayoutFrame",
                  "slowestSeq","slowestSentFrame","slowestReceivedFrame"]) {
              if (Number.isFinite(m[key])) out[key] = m[key];
            }
            if (m.sampleRate > 0) {
              const origin = now - ctx.currentTime * 1000;
              for (const key of ["clock","lastGapStart","lastGapEnd"]) {
                const frame = out[key+"Frame"];
                if (frame != null && frame >= 0) out[key+"Ms"] = Math.round(origin + frame*1000/m.sampleRate);
              }
            }
            data.worklet.push(out);
          });
          this.port.start();
        }
      }
      return result;
    };
    AudioNode.prototype.disconnect = function(...args) {
      const result = disconnect.apply(this, args);
      if (routes.delete(this)) route("disconnect", this);
      return result;
    };
    // Each new LLVC stream starts its own underrun counter. The projection
    // retains old values between streams, so use the actual worker reports.
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(msg, ...args) {
      if (msg?.type === "open" && !msg.checkOnly && msg.voiceId) {
        this.addEventListener("message", ({data:m}) => {
          if (m?.type === "metrics")
            data.worker.push({ms:Date.now(), sessionId:m.sessionId, vcMs:m.vcMs, peakMs:m.peakMs, glitches:m.glitches,
              maxGapMs:m.maxGapMs, reserveMs:m.reserveMs, queueDrops:m.queueDrops});
        });
      }
      return post.call(this, msg, ...args);
    };
  }
  window.closedAudioSessions = () => data.worklet.filter(x => x.final).length;
  window.soak = action => {
    if (action === "arm") {
      data = empty();
      return Date.now();
    }
    if (action === "begin") {
      firstMs = last = undefined;
      started = lastWall = performance.now();
      running = true;
      request = requestAnimationFrame(tick);
    }
    if (action === "end") {
      running = false;
      cancelAnimationFrame(request);
    }
    const now = performance.now();
    const result = {...data, ms:Date.now(), elapsedMs:Math.round(now-started),
      firstMs, tailMs:Math.round(now-lastWall), hidden:document.hidden};
    data = empty();
    if (topPage) {
      const ctx = window.masterMonitor?.context;
      result.output = {state:ctx?.state, routes:routes.size,
        primary:document.documentElement.dataset.stagePrimary === "true",
        mic:(window.testTracks || []).filter(t=>t.readyState==="live").length,
        cards:document.querySelectorAll("#awardGrid .winner-card").length,
        highlights:document.querySelectorAll("#awardGrid .is-speaking-highlight").length};
      // Some browser builds expose cumulative hardware playout counters.
      // Never substitute zeros when they are unavailable.
      const stats = ctx?.playoutStats;
      if (stats) result.output.playout = {fallbackMs:stats.fallbackFramesDuration,
        fallbackEvents:stats.fallbackFramesEvents, totalMs:stats.totalFramesDuration};
    } else {
      result.cameraTracks = cameraTracks.filter(t=>t.readyState==="live").length;
      result.cameraOpens = captureLog.length;
    }
    return result;
  };
}
