const DEFAULT_STUDIO_URL = resolveStudioUrl(process.env.LIVE2D_STUDIO_URL);
const TARGET_CHARACTER_ID = "onigiri_mc";
const MAX_RESPONSE_BYTES = 256 * 1024;

const ALL_AVATAR_PROPS = Object.freeze([
  "prop_golden_onigiri",
  "prop_trophy",
  "prop_void_sweat",
  "prop_matsuri_fan",
  "prop_cheer_glowstick",
  "prop_headband_ganbatte",
  "prop_feast_rice_chopsticks",
  "prop_hana_onigiri_snack",
  "prop_full_tea_cup",
  "prop_party_popper",
  "prop_party_shades",
  "prop_floating_hearts_notes",
  "prop_glowstick_R",
  "prop_glowstick_L",
  "prop_feast_bowl_plain"
]);

const ALL_ARM_R_PARTS = Object.freeze([
  "arm_R",
  "arm_R_idle",
  "arm_R_cheer",
  "arm_R_thumbsup",
  "arm_R_wave",
  "arm_R_chopsticks"
]);

const ALL_ARM_L_PARTS = Object.freeze([
  "arm_L",
  "arm_L_idle",
  "arm_L_cheer",
  "arm_L_thumbsup",
  "arm_L_finger_heart",
  "arm_L_mini_heart"
]);

const ALL_ARM_BOTH_PARTS = Object.freeze([
  "arm_both_heart",
  "arm_both_heart_hollow",
  "arm_both_heart_glow",
  "arm_both_onigiri"
]);

const ALL_POSE_PARTS = Object.freeze([
  ...ALL_ARM_R_PARTS,
  ...ALL_ARM_L_PARTS,
  ...ALL_ARM_BOTH_PARTS,
  "headdress_top_hat"
]);

const PROP_AUTO_ARM_R = Object.freeze({
  prop_glowstick_R: "arm_R_cheer",
  prop_feast_bowl_plain: "arm_R_chopsticks"
});

const PROP_AUTO_ARM_L = Object.freeze({
  prop_golden_onigiri: "arm_L",
  prop_trophy: "arm_L",
  prop_matsuri_fan: "arm_L_cheer",
  prop_cheer_glowstick: "arm_L_cheer",
  prop_feast_rice_chopsticks: "arm_L",
  prop_hana_onigiri_snack: "arm_L",
  prop_full_tea_cup: "arm_L",
  prop_party_popper: "arm_L_cheer",
  prop_glowstick_L: "arm_L_cheer",
  prop_feast_bowl_plain: "arm_L"
});

function buildAvatarPartsPatch(activeIds = []) {
  const set = new Set(Array.isArray(activeIds) ? activeIds : []);
  const patch = {};
  for (const propId of ALL_AVATAR_PROPS) {
    patch[propId] = set.has(propId);
  }

  const explicitBoth = ALL_ARM_BOTH_PARTS.find(id => set.has(id)) || null;
  if (explicitBoth) {
    for (const id of ALL_ARM_R_PARTS) patch[id] = false;
    for (const id of ALL_ARM_L_PARTS) patch[id] = false;
    for (const id of ALL_ARM_BOTH_PARTS) patch[id] = id === explicitBoth;
  } else {
    for (const id of ALL_ARM_BOTH_PARTS) patch[id] = false;
    let targetR = ALL_ARM_R_PARTS.find(id => set.has(id)) || null;
    let targetL = ALL_ARM_L_PARTS.find(id => set.has(id)) || null;
    if (!targetR) {
      for (const propId of set) {
        if (PROP_AUTO_ARM_R[propId]) {
          targetR = PROP_AUTO_ARM_R[propId];
          break;
        }
      }
    }
    if (!targetL) {
      for (const propId of set) {
        if (PROP_AUTO_ARM_L[propId]) {
          targetL = PROP_AUTO_ARM_L[propId];
          break;
        }
      }
    }
    targetR = targetR || "arm_R";
    targetL = targetL || "arm_L";
    for (const id of ALL_ARM_R_PARTS) patch[id] = id === targetR;
    for (const id of ALL_ARM_L_PARTS) patch[id] = id === targetL;
  }

  // Headband always hides the top hat; removing the headband cleanly restores it
  patch.headdress_top_hat = !set.has("prop_headband_ganbatte");
  return patch;
}

// Keep the reading posture quiet. The nod is a separate post-audio cue.
function gesture(...beats) {
  return Object.freeze(beats.map(([t, params]) => ({ t, ease: "easeInOut", params })));
}
const MOTION_PRESETS = Object.freeze({
  // Lean toward the free hand. Give the audience time to answer before
  // lowering it. The microphone settles away from the mouth a little first.
  listening: gesture(
    [0,    { ParamAngleZ: 0, ParamAngleY: 0, ParamBodyAngleZ: 0, ParamArmL: 0.08, ParamArmR: 0.1, ParamBodyY: 0 }],
    [0.21, { ParamAngleZ: -2, ParamAngleY: -4, ParamBodyAngleZ: -1, ParamArmL: 0.24, ParamArmR: -0.44, ParamBodyY: -0.08 }],
    [0.62, { ParamAngleZ: 10, ParamAngleY: 2, ParamBodyAngleZ: 6.5, ParamArmL: 1, ParamArmR: -0.56, ParamBodyY: 0.07 }],
    [1.38, { ParamAngleZ: 9, ParamAngleY: 3, ParamBodyAngleZ: 5.5, ParamArmL: 0.97, ParamArmR: -0.48, ParamBodyY: 0.01 }],
    [1.72, { ParamAngleZ: 7, ParamAngleY: 0, ParamBodyAngleZ: 4.8, ParamArmL: 0.91, ParamArmR: -0.36, ParamBodyY: -0.03 }],
    [2.23, { ParamAngleZ: 0, ParamAngleY: 0, ParamBodyAngleZ: 0, ParamArmL: 0.08, ParamArmR: 0.1, ParamBodyY: 0 }]),
  anticipation: gesture(
    [0, { ParamAngleY: 0, ParamBodyY: 0 }],
    [0.4, { ParamAngleY: -6, ParamBodyY: -0.15, ParamArmL: 0.22 }],
    [1.13, { ParamAngleY: 8, ParamEyeBallY: 0.52, ParamBodyY: 0.27, ParamArmL: 0.59 }],
    [1.62, { ParamAngleY: 3, ParamEyeBallY: 0.2, ParamBodyY: 0.12, ParamArmL: 0.43 }],
    [2.03, { ParamAngleY: 0, ParamEyeBallY: 0, ParamBodyY: 0, ParamArmL: 0.14 }]),
  // Eyes lead the turn, then the torso carries it. Directional values are
  // scaled by the projection from the actual label centres, never by flipping
  // the artwork, lettering or the microphone to the other hand.
  introduce: gesture(
    [0,    { ParamArmL: 0.08, ParamArmR: 0.1, ParamAngleX: 0, ParamAngleZ: 0, ParamBodyAngleX: 0, ParamBodyAngleZ: 0, ParamEyeBallX: 0 }],
    [0.35, { ParamArmL: 0.28, ParamArmR: -0.08, ParamAngleX: 10, ParamAngleZ: 1.8, ParamBodyAngleX: 3, ParamBodyAngleZ: 2.8, ParamEyeBallX: 0.9 }],
    [0.7,  { ParamArmL: 0.76, ParamArmR: -0.44, ParamAngleX: 17, ParamAngleZ: 3, ParamBodyAngleX: 9.5, ParamBodyAngleZ: 7.4, ParamEyeBallX: 0.82 }],
    [1.47, { ParamArmL: 0.68, ParamArmR: -0.36, ParamAngleX: 15, ParamAngleZ: 2, ParamBodyAngleX: 8.2, ParamBodyAngleZ: 6.1, ParamEyeBallX: 0.77 }],
    [2.14, { ParamArmL: 0.08, ParamArmR: 0.1, ParamAngleX: 0, ParamAngleZ: 0, ParamBodyAngleX: 0, ParamBodyAngleZ: 0, ParamEyeBallX: 0 }]),
  name_read: gesture(
    [0, { ParamArmR: 0.2 }], [0.34, { ParamAngleY: -2, ParamArmR: 0.28 }],
    [1.37, { ParamAngleY: 0, ParamArmR: 0.24 }]),
  name_nod: gesture(
    [0, { ParamAngleY: 0 }], [0.16, { ParamAngleY: -6, ParamBodyAngleY: -1.8 }],
    [0.35, { ParamAngleY: 1, ParamBodyAngleY: 0 }], [0.43, { ParamAngleY: 0 }]),
  photo: gesture(
    [0, { ParamArmL: 0.12, ParamArmR: 0.22 }],
    [0.45, { ParamArmL: 0.8, ParamArmR: 0.34, ParamAngleZ: 6, ParamBodyAngleZ: 3 }],
    [2.68, { ParamArmL: 0.8, ParamArmR: 0.34, ParamAngleZ: 6, ParamBodyAngleZ: 3 }],
    [3.2, { ParamArmL: 0.12, ParamArmR: 0.22, ParamAngleZ: 0, ParamBodyAngleZ: 0 }]),
  greet_wave: Object.freeze([
    { t: 0.0, params: { ParamAngleZ: 0, ParamArmL: 0.1, ParamArmR: 0.25 } },
    { t: 0.35, ease: "easeOut", params: { ParamAngleZ: 6, ParamAngleY: 5, ParamArmL: 0.9, ParamArmR: 0.35 } },
    { t: 0.75, ease: "easeInOut", params: { ParamAngleZ: -5, ParamAngleY: 3, ParamArmL: 0.2 } },
    { t: 1.15, ease: "easeInOut", params: { ParamAngleZ: 6, ParamAngleY: 5, ParamArmL: 0.92 } },
    { t: 1.65, ease: "easeOut", params: { ParamAngleZ: 0, ParamAngleY: 0, ParamArmL: 0.05, ParamArmR: 0.1 } }
  ]),
  roof_open_hype: Object.freeze([
    { t: 0.0, params: { ParamAngleY: 0, ParamEyeBallY: 0, ParamArmL: 0, ParamBodyY: 0 } },
    { t: 0.4, ease: "easeOut", params: { ParamAngleY: 14, ParamEyeBallY: 0.82, ParamArmL: 0.85, ParamArmR: 0.65, ParamBodyY: 0.55 } },
    { t: 1.8, ease: "easeInOut", params: { ParamAngleY: 12, ParamAngleZ: 5, ParamEyeBallY: 0.75, ParamArmL: 0.72, ParamBodyY: 0.2 } },
    { t: 2.4, ease: "easeOut", params: { ParamAngleY: 0, ParamAngleZ: 0, ParamEyeBallY: 0, ParamArmL: 0.1, ParamBodyY: 0 } }
  ]),
  congrats_bow: Object.freeze([
    { t: 0.0, params: { ParamAngleY: 0, ParamBodyAngleZ: 0, ParamArmR: 0.35, ParamHatLift: 0, ParamHatTilt: 0 } },
    { t: 0.45, ease: "easeInOut", params: { ParamAngleY: -8, ParamBodyAngleY: -7, ParamBodyAngleZ: -5, ParamArmL: 0.6, ParamArmR: 0.3, ParamHatLift: 0.62, ParamHatTilt: 0.68, ParamHatOffsetX: 0.42 } },
    { t: 1.0, ease: "easeOut", params: { ParamAngleY: 6, ParamBodyAngleY: 2, ParamBodyAngleZ: 4, ParamArmL: 0.85, ParamArmR: 0.35, ParamHatLift: 0.25, ParamHatTilt: 0.2, ParamHatOffsetX: 0.12 } },
    { t: 1.7, ease: "easeOut", params: { ParamAngleY: 0, ParamBodyAngleY: 0, ParamBodyAngleZ: 0, ParamArmL: 0.1, ParamArmR: 0.15, ParamHatLift: 0, ParamHatTilt: 0, ParamHatOffsetX: 0 } }
  ]),
  hat_tip_bow: Object.freeze([
    { t: 0.0, params: { ParamBodyAngleY: 0, ParamHatLift: 0, ParamHatTilt: 0, ParamHatOffsetX: 0 } },
    { t: 0.38, ease: "easeOut", params: { ParamBodyAngleY: -7.5, ParamAngleY: -6, ParamHatLift: 0.82, ParamHatTilt: 0.85, ParamHatOffsetX: 0.55, ParamBodyY: -0.25 } },
    { t: 1.05, ease: "easeInOut", params: { ParamBodyAngleY: -6.5, ParamAngleY: -4, ParamHatLift: 0.78, ParamHatTilt: 0.78, ParamHatOffsetX: 0.52, ParamBodyY: -0.18 } },
    { t: 1.65, ease: "easeOut", params: { ParamBodyAngleY: 0, ParamAngleY: 2, ParamHatLift: 0, ParamHatTilt: 0, ParamHatOffsetX: 0, ParamBodyY: 0.15 } },
    { t: 1.95, ease: "easeOut", params: { ParamAngleY: 0, ParamBodyY: 0 } }
  ]),
  dance_groove: Object.freeze([
    { t: 0.0, params: { ParamBodyAngleZ: 0, ParamBodyY: -0.35, ParamArmL: 0.3, ParamArmR: -0.2, ParamLegL: 0, ParamLegR: 0 } },
    { t: 0.35, ease: "easeOut", params: { ParamBodyAngleZ: 9, ParamAngleZ: 8, ParamBodyY: 0.58, ParamArmL: 0.92, ParamArmR: -0.55, ParamLegL: 0.88, ParamLegR: 0.05 } },
    { t: 0.7, ease: "easeInOut", params: { ParamBodyAngleZ: 0, ParamAngleZ: 0, ParamBodyY: -0.42, ParamArmL: 0.1, ParamArmR: 0.1, ParamLegL: 0, ParamLegR: 0 } },
    { t: 1.05, ease: "easeOut", params: { ParamBodyAngleZ: -9, ParamAngleZ: -8, ParamBodyY: 0.58, ParamArmL: -0.55, ParamArmR: 0.92, ParamLegL: 0.05, ParamLegR: 0.88 } },
    { t: 1.4, ease: "easeInOut", params: { ParamBodyAngleZ: 0, ParamAngleZ: 0, ParamBodyY: -0.4, ParamArmL: 0.15, ParamArmR: 0.15, ParamLegL: 0, ParamLegR: 0 } },
    { t: 1.75, ease: "easeOut", params: { ParamBodyAngleZ: 7, ParamAngleZ: 7, ParamBodyY: 0.65, ParamArmL: 0.95, ParamArmR: 0.95, ParamLegL: 0.75, ParamLegR: 0.15, ParamHatLift: 0.38 } },
    { t: 2.25, ease: "easeOut", params: { ParamBodyAngleZ: 0, ParamAngleZ: 0, ParamBodyY: 0, ParamArmL: 0.08, ParamArmR: 0.08, ParamLegL: 0, ParamLegR: 0, ParamHatLift: 0 } }
  ]),
  double_cheer: Object.freeze([
    { t: 0.0, params: { ParamBodyY: -0.3, ParamArmL: 0.2, ParamArmR: 0.2 } },
    { t: 0.35, ease: "easeOut", params: { ParamBodyY: 0.72, ParamArmL: 0.96, ParamArmR: 0.96, ParamLegL: 0.65, ParamLegR: 0.65, ParamHatLift: 0.45 } },
    { t: 0.75, ease: "easeInOut", params: { ParamBodyY: -0.35, ParamArmL: 0.55, ParamArmR: 0.55, ParamLegL: 0, ParamLegR: 0, ParamHatLift: 0 } },
    { t: 1.15, ease: "easeOut", params: { ParamBodyY: 0.68, ParamArmL: 0.96, ParamArmR: 0.96, ParamLegL: 0.55, ParamLegR: 0.55, ParamHatLift: 0.35 } },
    { t: 1.65, ease: "easeOut", params: { ParamBodyY: 0, ParamArmL: 0.15, ParamArmR: 0.15, ParamLegL: 0, ParamLegR: 0, ParamHatLift: 0 } }
  ]),
  feast_chew: Object.freeze([
    { t: 0.0, params: { ParamArmR: 0.1, ParamMouthOpenY: 0.65, ParamCheekPuff: 0.1 } },
    { t: 0.35, ease: "easeInOut", params: { ParamArmR: 0.42, ParamMouthOpenY: 0.85, ParamCheekPuff: 0.05, ParamAngleY: -3 } },
    { t: 0.7, ease: "easeInOut", params: { ParamArmR: 0.12, ParamMouthOpenY: 0.12, ParamCheekPuff: 0.62, ParamAngleZ: 4 } },
    { t: 1.05, ease: "easeInOut", params: { ParamArmR: 0.15, ParamMouthOpenY: 0.45, ParamCheekPuff: 0.45, ParamAngleZ: -4 } },
    { t: 1.45, ease: "easeInOut", params: { ParamArmR: 0.4, ParamMouthOpenY: 0.75, ParamCheekPuff: 0.15, ParamAngleZ: 3 } },
    { t: 1.85, ease: "easeOut", params: { ParamArmR: 0.1, ParamMouthOpenY: 0.2, ParamCheekPuff: 0.35, ParamAngleZ: 0, ParamAngleY: 0 } }
  ]),
  award_announce: Object.freeze([
    { t: 0.0, params: { ParamArmR: 0.25, ParamAngleY: 2 } },
    { t: 0.4, ease: "easeOut", params: { ParamArmR: 0.34, ParamAngleY: 6, ParamAngleZ: 4, ParamArmL: 0.52 } },
    { t: 1.2, ease: "easeInOut", params: { ParamArmR: 0.28, ParamAngleY: -3, ParamAngleZ: -3, ParamArmL: 0.2 } },
    { t: 1.8, ease: "easeOut", params: { ParamArmR: 0.15, ParamAngleY: 0, ParamAngleZ: 0, ParamArmL: 0.08 } }
  ]),
  void_shrug: Object.freeze([
    { t: 0.0, params: { ParamAngleZ: 0, ParamAngleX: 0, ParamHatLift: 0 } },
    { t: 0.3, ease: "easeInOut", params: { ParamAngleZ: -10, ParamAngleX: -12, ParamArmL: 0.45, ParamHatLift: 0.55, ParamHatTilt: 0.35 } },
    { t: 0.7, ease: "easeInOut", params: { ParamAngleZ: 9, ParamAngleX: 12, ParamArmL: 0.35, ParamHatLift: 0.2, ParamHatTilt: -0.2 } },
    { t: 1.1, ease: "easeInOut", params: { ParamAngleZ: -6, ParamAngleX: -6, ParamHatLift: 0, ParamHatTilt: 0 } },
    { t: 1.5, ease: "easeOut", params: { ParamAngleZ: 0, ParamAngleX: 0, ParamArmL: 0.05 } }
  ])
});

const EYE_CHANNEL_VALUES = Object.freeze(["normal", "closed", "starry", "heart", "surprised", "cry", "money"]);
const MOUTH_CHANNEL_VALUES = Object.freeze(["normal", "smile", "open", "pout", "yawn", "cry_wavy", "feast_drool"]);

function normalizeFacialChannelInput(raw, allowed) {
  if ([null, "", "inherit", "clear"].includes(raw)) return { ok: true, value: null };
  return allowed.includes(raw) ? { ok: true, value: raw } : { ok: false };
}

function mapLogicalExpressionToStudio(expression) {
  switch (String(expression || "default").trim().toLowerCase()) {
    case "sleepy":
      return "sleepy";
    case "happy":
      return "happy";
    case "wink":
    case "amused":
      return "amused";
    case "starry":
    case "surprised":
      return "surprised";
    case "shocked":
      return "shocked";
    case "cry":
    case "crying":
      return "cry";
    case "heart_eyes":
    case "heart":
      return "heart_eyes";
    case "money_eyes":
    case "money":
      return "money_eyes";
    case "feast_happy":
    case "feast":
    case "drool":
      return "feast_happy";
    case "feast_full":
    case "full":
      return "feast_full";
    case "pout":
    case "shy":
      return "shy";
    case "focused":
      return "focused";
    case "smug":
      return "smug";
    case "neutral":
    case "default":
    default:
      return "default";
  }
}

function parseLoopbackUrl(raw) {
  if (typeof raw !== "string" || /[\\\x00-\x1f\x7f]/.test(raw) ||
      !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase())) return null;
    return url.port === "0" || url.username || url.password ? null : url;
  } catch { return null; }
}

function resolveStudioUrl(raw = process.env.LIVE2D_STUDIO_URL) {
  const fallback = "http://127.0.0.1:5173";
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "string" || /[\x00-\x1f\x7f]/.test(raw)) return null;
  const trimmed = raw.trim();
  return trimmed ? parseStudioOrigin(trimmed) : fallback;
}

function parseStudioOrigin(raw) {
  const url = parseLoopbackUrl(raw);
  return url && /^https?:\/\/[^/?#]+\/?$/i.test(raw) ? url.origin : null;
}

function localAudio(raw) {
  return typeof raw === "string" && !/[\\\x00-\x1f\x7f]/.test(raw) &&
    ((raw.startsWith("/") && !raw.startsWith("//")) || Boolean(parseLoopbackUrl(raw)));
}

function boundedMs(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(60000, value)) : fallback;
}

function studioError(message, isOffline = true, status) {
  return Object.assign(new Error(message), { isOffline, status });
}

async function cancelBody(response) {
  try { await response?.body?.cancel?.(); } catch { /* Already closed or aborted. */ }
}

async function readBoundedJson(response, signal, maxBytes) {
  const oversized = () => Object.assign(studioError("Studio 回應過大", true, response.status), { oversized: true });
  if (typeof response.headers?.get === "function") {
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > maxBytes) {
      await cancelBody(response);
      throw oversized();
    }
  }

  if (typeof response.body?.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    const cancel = async () => {
      try { await reader.cancel(); } catch { /* Preserve the original failure. */ }
    };
    // Also unblock pending reads on streams that ignore the fetch signal.
    signal.addEventListener("abort", cancel, { once: true });
    try {
      while (true) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) throw oversized();
        if (chunk.byteLength) chunks.push(chunk);
      }
    } catch (err) {
      if (!signal.aborted) await cancel();
      throw err;
    } finally {
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8"));
  }

  // Lightweight fetch substitutes may expose only text() or json().
  if (typeof response.text === "function") {
    const text = await response.text();
    signal.throwIfAborted();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw oversized();
    return JSON.parse(text);
  }
  if (typeof response.json === "function") return response.json();
}

function parseDeliveredTo(data) {
  return Number.isInteger(data?.deliveredTo) && data.deliveredTo >= 0 ? data.deliveredTo : null;
}

function deliveryMetadata(response) {
  const deliveredTo = parseDeliveredTo(response);
  return deliveredTo === null ? {} : { deliveredTo, delivered: deliveredTo > 0 };
}

function createAvatarBridge({
  studioUrl = DEFAULT_STUDIO_URL,
  fetchImpl = globalThis.fetch,
  autoSelect = true,
  statusTtlMs = 2500,
  maxResponseBytes = MAX_RESPONSE_BYTES,
  timeoutMs
} = {}) {
  const baseUrl = parseStudioOrigin(studioUrl);
  const ttl = boundedMs(statusTtlMs, 2500);
  const maxBytes = Number.isFinite(maxResponseBytes) && maxResponseBytes > 0
    ? Math.max(1024, Math.min(1024 * 1024, Math.floor(maxResponseBytes))) : MAX_RESPONSE_BYTES;
  const disconnected = { characterId: null, expressions: [], props: [], clientReady: false, connectedClients: 0 };
  let cachedHealth = { ...disconnected, online: false, studioUrl: baseUrl, checkedAt: 0, lastError: null };
  let statusVerifiedAt = 0;
  let offlineCheckedAt = 0;
  let stateSeq = 0;
  let inFlightProbe;

  function getCachedStatus() {
    return Object.freeze({
      ...cachedHealth,
      expressions: Object.freeze([...cachedHealth.expressions]),
      props: Object.freeze([...cachedHealth.props])
    });
  }

  async function requestJson(pathname, { body, timeoutMs: limit = 1800 } = {}) {
    if (!baseUrl) throw studioError("Studio URL 僅限本機根網址");
    const controller = new AbortController();
    const timedOut = () => studioError("連線逾時");
    const aborted = err => controller.signal.aborted || ["AbortError", "TimeoutError"].includes(err?.name);
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(timedOut());
      }, boundedMs(limit, 1800));
    });
    async function send() {
      const response = await fetchImpl(baseUrl + pathname, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? { Accept: "application/json" } :
          { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: "error"
      });
      if (controller.signal.aborted) {
        await cancelBody(response);
        throw timedOut();
      }
      let data;
      try {
        data = await readBoundedJson(response, controller.signal, maxBytes);
      } catch (err) {
        if (err?.oversized) throw err;
        if (aborted(err)) throw timedOut();
        // Preserve HTTP errors even when the body is not JSON.
      }
      if (controller.signal.aborted) throw timedOut();
      const { status } = response;
      if (!response.ok || data?.ok === false) {
        throw studioError(data?.error || "HTTP " + status, !response.ok && !(status >= 400 && status < 500), status);
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) throw studioError("Studio 未回傳有效 JSON", true, status);
      return data;
    }
    try {
      const sendPromise = send();
      sendPromise.catch(() => {});
      return await Promise.race([sendPromise, deadline]);
    } catch (err) {
      if (err?.oversized) throw err;
      if (aborted(err)) throw timedOut();
      if (err?.isOffline !== undefined) throw err;
      throw studioError(err?.message || String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  function record(seq, error, { fromProbe = false, metadata } = {}) {
    if (seq !== stateSeq) return;
    // A rejected command cannot establish reachability. A valid status
    // response can, even when the subsequent character selection is denied.
    let online = cachedHealth.online;
    if (!error) online = true;
    else if (error.isOffline) online = false;
    else if (metadata) online = true;
    const checkedAt = Date.now();
    if (online) {
      offlineCheckedAt = 0;
      if (fromProbe) statusVerifiedAt = checkedAt;
    } else {
      statusVerifiedAt = 0;
      if (fromProbe) offlineCheckedAt = checkedAt;
    }
    cachedHealth = {
      ...cachedHealth, ...(online ? metadata : disconnected),
      online, checkedAt, lastError: error?.message ?? null
    };
  }

  async function probe(seq, limit) {
    try {
      const data = await requestJson("/api/agent/status", { timeoutMs: limit });
      if (seq !== stateSeq) return getCachedStatus();
      const clients = Array.isArray(data.clients) ? data.clients : null;
      let primary;
      if (clients) {
        if (clients.some(c => !c || typeof c !== "object" || Array.isArray(c))) {
          throw studioError("此服務並非 Studio Agent");
        }
        const id = data.primaryClientId;
        primary = (id != null && clients.find(c => c?.clientId === id || c?.id === id)) ||
          clients.find(c => c?.primary) || clients[0];
      } else {
        const legacy = data.primary && typeof data.primary === "object" && !Array.isArray(data.primary);
        if (!legacy && !data.characterId) {
          throw studioError("此服務並非 Studio Agent");
        }
        primary = legacy ? data.primary : data;
      }
      let characterId = primary?.characterId || null;
      const available = primary?.availableCharacters;
      let selectionError;
      if (autoSelect && primary && characterId !== TARGET_CHARACTER_ID &&
          Array.isArray(available) && available.includes(TARGET_CHARACTER_ID)) {
        try {
          await requestJson("/api/agent/state", { body: { characterId: TARGET_CHARACTER_ID }, timeoutMs: limit });
          characterId = TARGET_CHARACTER_ID;
        } catch (err) { selectionError = err; }
      }
      const clientReady = clients ? Boolean(primary) : Boolean(characterId);
      const metadata = {
        characterId, clientReady, connectedClients: clients?.length ?? Number(clientReady),
        expressions: Array.isArray(primary?.expressions) ? [...primary.expressions] : [],
        props: Array.isArray(primary?.props) ? [...primary.props] : []
      };
      record(seq, selectionError, { fromProbe: true, metadata });
    } catch (err) {
      record(seq, studioError(err.message, true, err.status), { fromProbe: true });
    }
    return getCachedStatus();
  }

  function checkStatus({ force = false, timeoutMs: limit = timeoutMs ?? 1200 } = {}) {
    if (!force && inFlightProbe) return inFlightProbe;
    if (!force) {
      const now = Date.now();
      if ((statusVerifiedAt && now - statusVerifiedAt < ttl) ||
          (offlineCheckedAt && now - offlineCheckedAt < Math.min(ttl, 1000))) {
        return Promise.resolve(getCachedStatus());
      }
    }
    const pending = probe(++stateSeq, limit).finally(() => {
      if (inFlightProbe === pending) inFlightProbe = null;
    });
    inFlightProbe = pending;
    return pending;
  }

  function beginCommand() {
    inFlightProbe = null;
    return ++stateSeq;
  }

  function failure(err) {
    return { ok: false, offline: err.isOffline, status: err.status, error: err.message };
  }

  async function command(pathname, body, limit) {
    const seq = beginCommand();
    try {
      const response = await requestJson(pathname, { body, timeoutMs: timeoutMs ?? limit });
      record(seq);
      return { ok: true, ...deliveryMetadata(response), response };
    } catch (err) {
      record(seq, err);
      return failure(err);
    }
  }

  async function setState({ state, expression, props, characterId, character } = {}) {
    const payload = {};
    if (state) payload.state = state;
    if (expression) payload.expression = mapLogicalExpressionToStudio(expression);
    if (props && typeof props === "object") payload.props = props;
    const resolvedCharacterId = characterId || character;
    if (resolvedCharacterId) payload.characterId = resolvedCharacterId;
    return command("/api/agent/state", payload, 1500);
  }

  async function perform({
    mode = "interrupt",
    expression = "happy",
    props = null,
    text = "",
    audioBuffer = null,
    audioUrl = null,
    audioMime = "audio/mpeg",
    motionPreset = null,
    keyframes = null
  } = {}) {
    const resolvedKeyframes =
      Array.isArray(keyframes) && keyframes.length > 0
        ? keyframes
        : (motionPreset && MOTION_PRESETS[motionPreset] ? MOTION_PRESETS[motionPreset] : []);

    const payload = {
      mode: mode === "queue" ? "queue" : "interrupt",
      expression: mapLogicalExpressionToStudio(expression),
      ...(props && typeof props === "object" ? { props } : {}),
      keyframes: resolvedKeyframes
    };

    if (audioUrl != null && !localAudio(audioUrl)) {
      return { ok: false, offline: false, error: "audioUrl 僅限本機或相對路徑" };
    }
    if (audioUrl) {
      payload.speech = { text: String(text || ""), audioUrl };
    } else if (Buffer.isBuffer(audioBuffer) && audioBuffer.length > 0) {
      payload.speech = {
        text: String(text || ""),
        audioBase64: audioBuffer.toString("base64"),
        audioMime: audioMime || "audio/mpeg"
      };
    } else if (text && String(text).trim()) {
      payload.speech = {
        text: String(text).trim(),
        rate: 1.05
      };
    }

    return command("/api/agent/perform", payload, 2500);
  }

  async function interrupt({ resetState = true, clearProps = true } = {}) {
    const seq = beginCommand();
    const limit = boundedMs(timeoutMs, 1200);
    let response, resetResponse, interruptError, resetError;
    try {
      response = await requestJson("/api/agent/interrupt", {
        body: { resetState: Boolean(resetState) }, timeoutMs: limit
      });
    } catch (err) {
      interruptError = err;
    }
    if (clearProps && !interruptError?.isOffline) {
      try {
        resetResponse = await requestJson("/api/agent/state", {
          body: {
            state: "idle",
            expression: mapLogicalExpressionToStudio("neutral"),
            props: buildAvatarPartsPatch(["arm_R", "arm_L", "headdress_top_hat"])
          },
          timeoutMs: limit
        });
      } catch (err) { resetError = err; }
    }
    record(seq, resetError || interruptError);
    if (interruptError) {
      return {
        ...failure(interruptError), interrupted: false,
        propsCleared: Boolean(clearProps && !interruptError.isOffline && !resetError),
        ...(resetError && { offline: resetError.isOffline, resetError: resetError.message })
      };
    }
    if (resetError) {
      return { ...failure(resetError), partial: true, interrupted: true, propsCleared: false,
        ...deliveryMetadata(response), response };
    }
    const resetDeliveredTo = parseDeliveredTo(resetResponse);
    return {
      ok: true, interrupted: true, propsCleared: Boolean(clearProps), ...deliveryMetadata(response),
      ...(resetDeliveredTo !== null ? { resetDeliveredTo, resetDelivered: resetDeliveredTo > 0 } : {}),
      response
    };
  }

  return {
    studioUrl: baseUrl,
    checkStatus,
    getCachedStatus,
    setState,
    perform,
    interrupt
  };
}

module.exports = {
  EYE_CHANNEL_VALUES, MOUTH_CHANNEL_VALUES, normalizeFacialChannelInput,
  MAX_RESPONSE_BYTES,
  parseStudioOrigin,
  resolveStudioUrl,
  boundedMs,
  DEFAULT_STUDIO_URL,
  TARGET_CHARACTER_ID,
  ALL_AVATAR_PROPS,
  ALL_POSE_PARTS,
  buildAvatarPartsPatch,
  MOTION_PRESETS,
  mapLogicalExpressionToStudio,
  createAvatarBridge
};
