const DEFAULT_STUDIO_URL = process.env.LIVE2D_STUDIO_URL || "http://127.0.0.1:5173";
const TARGET_CHARACTER_ID = "onigiri_mc";

const MOTION_PRESETS = Object.freeze({
  greet_wave: Object.freeze([
    { t: 0.0, params: { ParamAngleZ: 0, ParamArmL: 0.1, ParamArmR: 0.25 } },
    { t: 0.35, ease: "easeOut", params: { ParamAngleZ: 6, ParamAngleY: 5, ParamArmL: 0.9, ParamArmR: 0.35 } },
    { t: 0.75, ease: "easeInOut", params: { ParamAngleZ: -5, ParamAngleY: 3, ParamArmL: 0.2 } },
    { t: 1.15, ease: "easeInOut", params: { ParamAngleZ: 6, ParamAngleY: 5, ParamArmL: 0.92 } },
    { t: 1.65, ease: "easeOut", params: { ParamAngleZ: 0, ParamAngleY: 0, ParamArmL: 0.05, ParamArmR: 0.1 } }
  ]),
  roof_open_hype: Object.freeze([
    { t: 0.0, params: { ParamAngleY: 0, ParamEyeBallY: 0, ParamArmL: 0 } },
    { t: 0.4, ease: "easeOut", params: { ParamAngleY: 14, ParamEyeBallY: 0.82, ParamArmL: 0.78, ParamArmR: 0.45 } },
    { t: 1.8, ease: "easeInOut", params: { ParamAngleY: 12, ParamAngleZ: 5, ParamEyeBallY: 0.75, ParamArmL: 0.65 } },
    { t: 2.4, ease: "easeOut", params: { ParamAngleY: 0, ParamAngleZ: 0, ParamEyeBallY: 0, ParamArmL: 0.1 } }
  ]),
  congrats_bow: Object.freeze([
    { t: 0.0, params: { ParamAngleY: 0, ParamBodyAngleZ: 0, ParamArmR: 0.35 } },
    { t: 0.45, ease: "easeInOut", params: { ParamAngleY: -8, ParamBodyAngleZ: -5, ParamArmL: 0.6, ParamArmR: 0.5 } },
    { t: 1.0, ease: "easeOut", params: { ParamAngleY: 6, ParamBodyAngleZ: 4, ParamArmL: 0.82, ParamArmR: 0.45 } },
    { t: 1.7, ease: "easeOut", params: { ParamAngleY: 0, ParamBodyAngleZ: 0, ParamArmL: 0.1, ParamArmR: 0.15 } }
  ]),
  award_announce: Object.freeze([
    { t: 0.0, params: { ParamArmR: 0.45, ParamAngleY: 2 } },
    { t: 0.4, ease: "easeOut", params: { ParamArmR: 0.58, ParamAngleY: 6, ParamAngleZ: 4, ParamArmL: 0.42 } },
    { t: 1.2, ease: "easeInOut", params: { ParamArmR: 0.48, ParamAngleY: -3, ParamAngleZ: -3, ParamArmL: 0.18 } },
    { t: 1.8, ease: "easeOut", params: { ParamArmR: 0.25, ParamAngleY: 0, ParamAngleZ: 0, ParamArmL: 0.08 } }
  ]),
  void_shrug: Object.freeze([
    { t: 0.0, params: { ParamAngleZ: 0, ParamAngleX: 0 } },
    { t: 0.3, ease: "easeInOut", params: { ParamAngleZ: -10, ParamAngleX: -12, ParamArmL: 0.45 } },
    { t: 0.7, ease: "easeInOut", params: { ParamAngleZ: 9, ParamAngleX: 12, ParamArmL: 0.35 } },
    { t: 1.1, ease: "easeInOut", params: { ParamAngleZ: -6, ParamAngleX: -6 } },
    { t: 1.5, ease: "easeOut", params: { ParamAngleZ: 0, ParamAngleX: 0, ParamArmL: 0.05 } }
  ])
});

function mapLogicalExpressionToStudio(expression) {
  switch (String(expression || "default").trim().toLowerCase()) {
    case "happy":
      return "happy";
    case "wink":
    case "amused":
      return "amused";
    case "starry":
    case "surprised":
      return "surprised";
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

function createAvatarBridge({
  studioUrl = DEFAULT_STUDIO_URL,
  fetchImpl = globalThis.fetch,
  statusTtlMs = 2500
} = {}) {
  const baseUrl = String(studioUrl || DEFAULT_STUDIO_URL).replace(/\/+$/, "");
  let cachedHealth = {
    online: false,
    studioUrl: baseUrl,
    characterId: null,
    expressions: [],
    props: [],
    checkedAt: 0,
    lastError: null
  };

  async function requestJson(pathname, { method = "GET", body = undefined, timeoutMs = 1800 } = {}) {
    if (typeof fetchImpl !== "function") {
      throw new Error("Global fetch is unavailable");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}${pathname}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data?.error || `HTTP ${response.status}`);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function checkStatus({ force = false, timeoutMs = 1200 } = {}) {
    const now = Date.now();
    if (!force && cachedHealth.checkedAt > 0 && now - cachedHealth.checkedAt < statusTtlMs) {
      return cachedHealth;
    }
    try {
      const data = await requestJson("/api/agent/status", { method: "GET", timeoutMs });
      const primary = data?.primary || data?.clients?.[0] || data || {};
      const available = Array.isArray(primary.availableCharacters) ? primary.availableCharacters : [];
      const activeChar = primary.characterId || null;

      if (activeChar && activeChar !== TARGET_CHARACTER_ID && available.includes(TARGET_CHARACTER_ID)) {
        await requestJson("/api/agent/state", {
          method: "POST",
          body: { character: TARGET_CHARACTER_ID },
          timeoutMs
        }).catch(() => {});
      }

      cachedHealth = {
        online: true,
        studioUrl: baseUrl,
        characterId: available.includes(TARGET_CHARACTER_ID) ? TARGET_CHARACTER_ID : activeChar,
        expressions: Array.isArray(primary.expressions) ? primary.expressions : [],
        props: Array.isArray(primary.props) ? primary.props : [],
        checkedAt: now,
        lastError: null
      };
    } catch (err) {
      cachedHealth = {
        ...cachedHealth,
        online: false,
        studioUrl: baseUrl,
        checkedAt: now,
        lastError: err.name === "AbortError" ? "連線逾時" : (err.message || String(err))
      };
    }
    return cachedHealth;
  }

  function getCachedStatus() {
    return cachedHealth;
  }

  async function setState({ state, expression, props, character } = {}) {
    const payload = {};
    if (state) payload.state = state;
    if (expression) payload.expression = mapLogicalExpressionToStudio(expression);
    if (props && typeof props === "object") payload.props = props;
    if (character) payload.character = character;
    try {
      const res = await requestJson("/api/agent/state", {
        method: "POST",
        body: payload,
        timeoutMs: 1500
      });
      cachedHealth = { ...cachedHealth, online: true, checkedAt: Date.now(), lastError: null };
      return { ok: true, response: res };
    } catch (err) {
      cachedHealth = {
        ...cachedHealth,
        online: false,
        checkedAt: Date.now(),
        lastError: err.message || String(err)
      };
      return { ok: false, offline: true, error: cachedHealth.lastError };
    }
  }

  async function perform({
    mode = "interrupt",
    expression = "happy",
    props = null,
    text = "",
    audioBuffer = null,
    audioMime = "audio/mpeg",
    motionPreset = null,
    keyframes = null
  } = {}) {
    if (props && typeof props === "object") {
      await setState({ props });
    }

    const resolvedKeyframes =
      Array.isArray(keyframes) && keyframes.length > 0
        ? keyframes
        : (motionPreset && MOTION_PRESETS[motionPreset] ? MOTION_PRESETS[motionPreset] : []);

    const payload = {
      mode: mode === "queue" ? "queue" : "interrupt",
      expression: mapLogicalExpressionToStudio(expression),
      keyframes: resolvedKeyframes
    };

    if (Buffer.isBuffer(audioBuffer) && audioBuffer.length > 0) {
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

    try {
      const res = await requestJson("/api/agent/perform", {
        method: "POST",
        body: payload,
        timeoutMs: 2500
      });
      cachedHealth = { ...cachedHealth, online: true, checkedAt: Date.now(), lastError: null };
      return { ok: true, response: res };
    } catch (err) {
      cachedHealth = {
        ...cachedHealth,
        online: false,
        checkedAt: Date.now(),
        lastError: err.message || String(err)
      };
      return { ok: false, offline: true, error: cachedHealth.lastError };
    }
  }

  async function interrupt({ resetState = true, clearProps = true } = {}) {
    try {
      const res = await requestJson("/api/agent/interrupt", {
        method: "POST",
        body: { resetState: Boolean(resetState) },
        timeoutMs: 1200
      });
      if (clearProps) {
        await requestJson("/api/agent/state", {
          method: "POST",
          body: {
            state: "idle",
            expression: mapLogicalExpressionToStudio("neutral"),
            props: {
              prop_golden_onigiri: false,
              prop_matsuri_fan: false,
              prop_void_sweat: false
            }
          },
          timeoutMs: 1200
        }).catch(() => {});
      }
      cachedHealth = { ...cachedHealth, online: true, checkedAt: Date.now(), lastError: null };
      return { ok: true, response: res };
    } catch (err) {
      cachedHealth = {
        ...cachedHealth,
        online: false,
        checkedAt: Date.now(),
        lastError: err.message || String(err)
      };
      return { ok: false, offline: true, error: cachedHealth.lastError };
    }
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
  DEFAULT_STUDIO_URL,
  TARGET_CHARACTER_ID,
  MOTION_PRESETS,
  createAvatarBridge
};
