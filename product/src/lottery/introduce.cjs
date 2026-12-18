function isValidRect(rect) {
  return rect != null && Number.isFinite(rect.left) && Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0;
}

// Measure once when the gesture starts. Both the avatar and cards can be
// translated/scaled by the stage, so layout widths or slot names won't do.
function visibleBox(element) {
  if (typeof element?.getBoundingClientRect !== "function" ||
      element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) {
    return null;
  }
  const rect = element.getBoundingClientRect();
  return isValidRect(rect) ? rect : null;
}

function targets(doc) {
  if (!doc || typeof doc.querySelector !== "function") return [];
  const award = doc.querySelector('#awardMoment[aria-hidden="false"]');
  const draw = doc.querySelector('#drawMoment[aria-hidden="false"]');
  const grid = draw?.querySelector("#winnerGrid") || award?.querySelector("#awardReveal:not([hidden]) #awardGrid");
  if (grid) {
    const highlighted = visibleBox(grid.querySelector(".is-speaking-highlight .winner-name"));
    if (highlighted) return [highlighted];
    return Array.from(grid.querySelectorAll(".winner-name"), visibleBox).filter(Boolean);
  }
  const title = visibleBox(award?.querySelector("#awardCover:not([hidden]) #awardCoverTitle"));
  return title ? [title] : [];
}

function aimIntroduction(frames, actor, labels, width, height) {
  if (!Array.isArray(frames) || !isValidRect(actor) || !Number.isFinite(width) ||
      !Number.isFinite(height) || !(width > 0 && height > 0)) return frames;
  const validLabels = Array.isArray(labels) ? labels.filter(isValidRect) : [];
  // Match the eye anchor used by the stage's procedural gaze. The DOM's
  // positive Y points down, while Studio's head and eye Y point up.
  const centre = (start, size, fallback) => validLabels.length
    ? validLabels.reduce((sum, r) => sum + r[start] + r[size] / 2, 0) / validLabels.length : fallback;
  const dx = centre("left", "width", width / 2) - (actor.left + actor.width / 2);
  const dy = (actor.top + actor.height * .45) - centre("top", "height", height / 2);
  const clamp = v => Math.max(-1, Math.min(1, v));
  const x = clamp(dx / (width * .45));
  const y = clamp(dy / (height * .45)) * .7;
  // Preserve timing, easing, hand assignments and props. Never mirror the
  // artwork or mutate a cue shared with the audio route / rig recovery.
  return frames.map(frame => {
    const p = frame.params;
    if (!Number.isFinite(p?.ParamAngleX) || !Number.isFinite(p.ParamEyeBallX)) return frame;
    const params = { ...p,
      ParamAngleX: p.ParamAngleX * x || 0, ParamEyeBallX: p.ParamEyeBallX * x || 0,
      ParamAngleY: p.ParamAngleX * y || 0, ParamEyeBallY: p.ParamEyeBallX * y || 0
    };
    for (const key of ["ParamAngleZ", "ParamBodyAngleX", "ParamBodyAngleZ"]) {
      if (Number.isFinite(p[key])) params[key] = p[key] * x || 0;
    }
    return { ...frame, params };
  });
}

function presentationKeyframes(visual, iframe, tracking) {
  const frames = visual?.keyframes;
  if (!visual || visual.motionPreset !== "introduce" || !frames?.length || tracking || visual.nameReading || visual.live) {
    return frames;
  }
  const doc = iframe?.ownerDocument;
  const viewport = doc?.defaultView;
  if (!doc || !viewport) return frames;
  return aimIntroduction(frames, visibleBox(iframe), targets(doc), viewport.innerWidth, viewport.innerHeight);
}

module.exports = { aimIntroduction, presentationKeyframes };
