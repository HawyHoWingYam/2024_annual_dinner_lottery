// Only installed by the isolated Playwright rehearsal. Both windows use the
// high-resolution clock relative to the same epoch. Never save PCM or images.
async () => {
  const now = () => Math.round((performance.timeOrigin+performance.now())*1000)/1000;
  const round = x => Math.round(x*100000)/100000;
  if (window.parent === window) {
    const node = window.speechAnalyser;
    if (!window.outputMonitor || node === window.outputMonitor || node?.context.state !== "running" || node.fftSize !== 512)
      throw Error("Missing independent 512-sample speech monitor");
    const levels = [], markers = [], values = new Float32Array(node.fftSize);
    const context = node.context;
    const fetch = window.fetch;
    window.fetch = function(url, opts) {
      if (url === "/api/stage/mc") {
        const {event, cueId} = JSON.parse(opts.body);
        markers.push({ms:now(), event, id:cueId});
      }
      return fetch.call(this, url, opts);
    };
    // Same analyser, window length and RMS gain as mcAudio.tick, sampled
    // independently from rAF. This also covers the tail after a cut.
    const timer = setInterval(() => {
      node.getFloatTimeDomainData(values);
      const ms = now();
      let power = 0;
      for (let i=0; i<values.length; i++) power += values[i]*values[i];
      levels.push([ms, round(Math.min(1, Math.sqrt(power/values.length)*5.2))]);
    }, 4);
    window.endLipProbe = () => {
      clearInterval(timer);
      window.fetch = fetch;
      return {levels, markers, rate:context.sampleRate, windowSamples:node.fftSize,
        baseLatencyMs:Number.isFinite(context.baseLatency) ? context.baseLatency*1000 : null,
        outputLatencyMs:Number.isFinite(context.outputLatency) ? context.outputLatency*1000 : null};
    };
    return;
  }

  // Use the same Vite module, including its HMR suffix if present. Hook the
  // actual render call after physics, never a second copy of the animation.
  const path = "/src/engine/webglRenderer.ts";
  const asset = performance.getEntriesByType("resource").find(e=>new URL(e.name).pathname===path);
  const {Live2DWebGLRenderer} = await import(asset?.name || new URL(path, location.href).href);
  const prototype = Live2DWebGLRenderer.prototype;
  const render = prototype.render;
  const draws = [], cues = [];
  let current;
  function receive(event) {
    const m = event.data;
    if (event.source!==parent || m?.type!=="AVATAR_AUDIO_FRAME") return;
    const ms = now();
    if (m.status==="started") {
      current = {id:m.cueId, seq:m.seq, live:!!m.live, started:ms, frames:[]};
      cues.push(current);
    }
    if (!current || current.id!==m.cueId || current.seq!==m.seq) return;
    if (m.status==="playing") current.frames.push([ms, round(m.level)]);
    if (["ended","interrupted","error"].includes(m.status)) {
      current.end = ms;
      current.status = m.status;
      current = null;
    }
  }
  window.addEventListener("message", receive, true);
  prototype.render = function(params, options) {
    const result = render.call(this, params, options);
    if (!this.contextLost && this.parts.length && Number.isFinite(this.fOpenAlpha))
      draws.push([now(), round(params.ParamMouthOpenY), round(this.fOpenAlpha)]);
    return result;
  };
  window.lipDrawCount = () => draws.length;
  window.endLipProbe = () => {
    prototype.render = render;
    window.removeEventListener("message", receive, true);
    return {draws, cues};
  };
}
