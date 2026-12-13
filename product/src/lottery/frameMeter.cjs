// Do not include time spent loading the document or a hidden tab in the
// first visible frame window. If a visible frame stalls, keep the entire gap.
function frameMeter(stats, onVisibility, doc = document, schedule = requestAnimationFrame) {
  let epoch = null, last = null, deltas = [], stalls = 0;
  function reset() {
    last = epoch = null;
    deltas = [];
    for (const key of ["stageFps", "stageP95", "stageP99", "stageMax"]) delete stats[key];
    onVisibility();
  }
  function measure(t) {
    if (!doc.hidden && Number.isFinite(t)) {
      if (last === null) {
        epoch = last = t;
      } else if (t > last) {
        const dt = t - last;
        deltas.push(dt);
        if (dt > 100) stalls++;
        last = t;
        if (t - epoch >= 1500) {
          stats.stageFps = deltas.length * 1000 / (t - epoch);
          deltas.sort((a, b) => a - b);
          stats.stageP95 = deltas[Math.ceil(deltas.length * .95) - 1];
          stats.stageP99 = deltas[Math.ceil(deltas.length * .99) - 1];
          stats.stageMax = deltas[deltas.length - 1];
          stats.stageStalls = stalls;
          epoch = t;
          deltas = [];
        }
      }
    }
    schedule(measure);
  }
  doc.addEventListener("visibilitychange", reset);
  schedule(measure);
}

module.exports = { frameMeter };
