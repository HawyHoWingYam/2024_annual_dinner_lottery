function revealLayoutForCount(count) {
  return [1, 2, 3, 4, 5, 10].includes(count) ? String(count) : null;
}

function awardLayoutForCount(count) {
  if (!Number.isInteger(count) || count <= 0) return null;
  if (count <= 12) return String(count);
  return "dense";
}

// Pinned video and the 480 × 640 transparent portrait use a separate strip.
// Retain a full-height grid for names even when a corner video is large.
function projectionLayout(opts = {}) {
  const { width, height, count, notes, slot, video } = opts || {};
  const n = Number.isFinite(count) && count > 0 ? Math.max(1, Math.floor(count)) : 1;
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  const h = Number.isFinite(height) && height > 0 ? height : 0;
  if (!w || !h) {
    return { left: 0, right: 0, columns: Math.min(n, 5), gap: 0, clip: 0, margin: 0,
      offset: 0, ball: 1, scale: 0, lane: 0 };
  }
  const corner = video?.active && video?.mode === "corner";
  const actor = !!slot && slot !== "hidden" && !video?.active;
  const left = corner ? video.corner?.endsWith("left") : slot === "corner-left";
  const sizes = { sm: [0.22, 420], md: [0.30, 580], lg: [0.38, 740] };
  const [ratio, max] = sizes[video?.cornerSize] || sizes.md;
  const clip = Math.max(0, Math.floor(Math.min(w * ratio, max, h * 1.18)));
  const margin = Math.max(8, Math.min(24, width * .018));
  const single = n <= 1;
  const scale = Math.min(width / (single ? 1840 : 2400), height / (single ? 950 : 1180));
  const lane = corner ? clip + 2 * margin : actor ? Math.ceil(480 * scale + width * .009) : 0;
  const room = width - lane - width * .035;
  const gap = Math.min(width * .012, height * .021);
  const fit = columns => {
    const rows = Math.ceil(n / columns);
    const rowHeight = (height * (corner ? .765 : .80) - gap * (rows - 1)) / rows;
    return Math.floor(Math.min((room - gap * (columns - 1)) / columns,
      (rowHeight - (notes ? 9 : 0)) / (notes ? 1.095 : .925)));
  };
  let columns = n <= 5 ? n : Math.ceil(n / 2);
  let ball = fit(columns);
  // Avoid tiny labels on 4:3 displays with a large corner movie. Keep the
  // familiar row order unless another layout substantially improves legibility.
  let best = columns;
  for (let c = 1; c <= n; c++) {
    if (fit(c) > fit(best)) best = c;
  }
  if (fit(best) > ball && (ball <= 0 || fit(best) > ball * 1.1)) {
    columns = best;
    ball = fit(columns);
  }
  const clampedBall = Math.max(1, ball);
  const offset = (columns * Math.ceil(n / columns) - n) * (clampedBall + gap) / 2;
  return {
    left: left ? lane : 0, right: left ? 0 : lane, columns, gap, clip, margin, offset,
    ball: clampedBall, scale, lane
  };
}

module.exports = { revealLayoutForCount, awardLayoutForCount, projectionLayout };
