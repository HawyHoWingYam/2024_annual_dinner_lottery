function readRect(target) {
  if (!target) return null;
  return typeof target.getBoundingClientRect === "function" ? target.getBoundingClientRect() : target;
}

// The character is anchored at the edge of the free field. A resting glance
// follows that field without reading the boxes of every name on the page.
// Only a highlighted card or a moving worker needs screen coordinates (which
// callers may supply as cached plain rects or live DOM elements).
function stageGaze({ slot, timeMs, actor, viewport, card, showingResults, roof, exchanging, worker }) {
  const inward = slot === "corner-left" ? 1 : -1;
  const t = timeMs / 1000;
  if (slot === "roof-hype" || roof) return { x: inward * .22, y: .82 };

  if (card) {
    const rect = readRect(card);
    const origin = readRect(actor);
    const dx = (rect.left + rect.width * .5 - origin.left - origin.width * .5) / Math.max(1, viewport.innerWidth * .65);
    const dy = (origin.top + origin.height * .45 - rect.top - rect.height * .5) / Math.max(1, viewport.innerHeight * .65);
    return { x: Math.max(-.95, Math.min(.95, dx)), y: Math.max(-.85, Math.min(.85, dy)) };
  }

  // Restocking can pause mid-cycle. Never follow the worker behind a reveal.
  if (showingResults) {
    return { x: inward * (.35 + Math.sin(t * .85) * .045), y: .25 + Math.sin(t * .6) * .04 };
  }
  if (exchanging) return { x: inward * .38, y: -.48 };
  if (worker) {
    const rect = readRect(worker);
    const origin = readRect(actor);
    const dx = (rect.left + rect.width * .5 - origin.left - origin.width * .5) / Math.max(1, viewport.innerWidth * .6);
    return { x: inward * Math.max(-.5, Math.min(.9, dx * inward)), y: -.12 };
  }
  return { x: inward * (.22 - Math.sin(t * .85) * .16), y: Math.sin(t * .6) * .08 };
}

module.exports = { stageGaze };
