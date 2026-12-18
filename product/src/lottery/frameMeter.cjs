// Do not include time spent loading the document or a hidden tab in the
// first visible frame window. If a visible frame stalls, keep the entire gap.
const MAX_DELTAS = 2048;
const ascending = (a, b) => a - b;

function frameMeter(stats, onVisibility, doc = globalThis.document, schedule = requestAnimationFrame,
    cancel = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : null) {
  const deltas = [];
  let epoch = null, last = null, stalls = 0, frameCount = 0, maxDt = 0;
  let stopped = false, handle;
  function reset() {
    if (stopped) return;
    last = epoch = null;
    frameCount = maxDt = deltas.length = 0;
    for (const key of ["stageFps", "stageP95", "stageP99", "stageMax"]) delete stats[key];
    if (typeof onVisibility === "function") onVisibility();
  }
  function measure(t) {
    if (stopped) return;
    if (!doc?.hidden && Number.isFinite(t)) {
      if (last === null) {
        epoch = last = t;
      } else if (t > last) {
        const dt = t - last;
        frameCount++;
        maxDt = Math.max(dt, maxDt);
        if (deltas.length < MAX_DELTAS) deltas.push(dt);
        if (dt > 100) stalls++;
        last = t;
        if (t - epoch >= 1500) {
          stats.stageFps = frameCount * 1000 / (t - epoch);
          deltas.sort(ascending);
          stats.stageP95 = deltas[Math.ceil(deltas.length * .95) - 1];
          stats.stageP99 = deltas[Math.ceil(deltas.length * .99) - 1];
          stats.stageMax = maxDt;
          stats.stageStalls = stalls;
          epoch = t;
          frameCount = maxDt = deltas.length = 0;
        }
      }
    }
    if (!stopped) handle = schedule(measure);
  }
  doc?.addEventListener?.("visibilitychange", reset);
  handle = schedule(measure);
  return function stop() {
    if (stopped) return;
    stopped = true;
    doc?.removeEventListener?.("visibilitychange", reset);
    if (handle != null && cancel) cancel(handle);
  };
}

module.exports = { frameMeter };
