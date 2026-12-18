const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ALL_AVATAR_PROPS,
  MOTION_PRESETS,
  buildAvatarPartsPatch,
  mapLogicalExpressionToStudio,
  createAvatarBridge
} = require("./avatarBridge");

test("listening and introduction keep the mic, settle the arms and leave lip sync alone", () => {
  const arms = buildAvatarPartsPatch([]);
  assert.deepEqual(Object.keys(arms).filter(id => id.startsWith("arm_") && arms[id]).sort(), ["arm_L", "arm_R"]);
  const { listening, introduce } = MOTION_PRESETS;
  for (const motion of [listening, introduce]) {
    assert.deepEqual(motion.at(-1).params, motion[0].params);
    assert.equal(motion[0].t, 0);
    assert.ok(motion.at(-1).t > 2);
    for (const [i, frame] of motion.entries()) {
      assert.ok(i === 0 || frame.t > motion[i - 1].t);
      assert.ok(Object.keys(frame.params).every(id => !/^ParamMouth/.test(id)));
      assert.ok(frame.params.ParamArmR > -0.78 && frame.params.ParamArmR < 0.34);
      assert.ok(Math.abs(frame.params.ParamArmL) <= 1);
    }
  }
  const listen = listening.filter(f => f.params.ParamArmL > 0.9 && f.params.ParamAngleZ > 6);
  assert.ok(listen.at(-1).t - listen[0].t >= 1);
  const peak = name => introduce.reduce((a, b) => a.params[name] > b.params[name] ? a : b).t;
  assert.ok(peak("ParamEyeBallX") < peak("ParamBodyAngleX"));
});

test("avatarBridge degrades gracefully without throwing when sibling Live2D studio is offline", async () => {
  const bridge = createAvatarBridge({
    studioUrl: "http://127.0.0.1:59999",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    }
  });

  const health = await bridge.checkStatus({ force: true });
  assert.equal(health.online, false);
  assert.match(health.lastError, /ECONNREFUSED/);

  const perf = await bridge.perform({
    expression: "happy",
    text: "廠房生產部，陳志明！",
    audioBuffer: Buffer.from("fake-mp3"),
    motionPreset: "award_announce"
  });
  assert.equal(perf.ok, false);
  assert.equal(perf.offline, true);

  const intr = await bridge.interrupt();
  assert.equal(intr.ok, false);
  assert.equal(intr.offline, true);
});

test("avatarBridge sends base64 audio, keyframes, and auto-selects onigiri_mc when online", async () => {
  const requests = [];
  const bridge = createAvatarBridge({
    studioUrl: "http://127.0.0.1:5173",
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url, method: opts.method || "GET", body });
      if (url.endsWith("/api/agent/status")) {
        return {
          ok: true,
          json: async () => ({
            primary: {
              characterId: "langcore",
              availableCharacters: ["langcore", "onigiri_mc"],
              expressions: ["neutral", "happy", "wink", "starry", "pout"],
              props: [{ id: "prop_golden_onigiri", visible: false }]
            }
          })
        };
      }
      return {
        ok: true,
        json: async () => ({ ok: true })
      };
    }
  });

  const status = await bridge.checkStatus({ force: true });
  assert.equal(status.online, true);
  assert.equal(status.characterId, "onigiri_mc");
  assert.equal(requests[1].url, "http://127.0.0.1:5173/api/agent/state");
  assert.deepEqual(requests[1].body, { characterId: "onigiri_mc" });

  const perf = await bridge.perform({
    mode: "interrupt",
    expression: "starry",
    text: "屋頂打開喇！",
    audioBuffer: Buffer.from("hello-audio"),
    audioMime: "audio/mpeg",
    motionPreset: "roof_open_hype"
  });
  assert.equal(perf.ok, true);
  const lastReq = requests[requests.length - 1];
  assert.equal(lastReq.url, "http://127.0.0.1:5173/api/agent/perform");
  assert.equal(lastReq.body.expression, "surprised");
  assert.equal(lastReq.body.speech.audioBase64, Buffer.from("hello-audio").toString("base64"));
  assert.ok(lastReq.body.keyframes.length > 0);

  const intr = await bridge.interrupt();
  assert.equal(intr.ok, true);
  const resetReq = requests[requests.length - 1];
  assert.equal(resetReq.url, "http://127.0.0.1:5173/api/agent/state");
  assert.equal(resetReq.body.expression, "default");
  assert.equal(resetReq.body.props.arm_R, true);
  assert.equal(resetReq.body.props.arm_L, true);
  assert.equal(resetReq.body.props.prop_golden_onigiri, false);
});

test("avatarBridge supports v2 dramatic expressions, 15 props, and dance/hat/feast motion presets", () => {
  assert.equal(ALL_AVATAR_PROPS.length, 15);
  assert.equal(mapLogicalExpressionToStudio("shocked"), "shocked");
  assert.equal(mapLogicalExpressionToStudio("cry"), "cry");
  assert.equal(mapLogicalExpressionToStudio("heart_eyes"), "heart_eyes");
  assert.equal(mapLogicalExpressionToStudio("money_eyes"), "money_eyes");
  assert.equal(mapLogicalExpressionToStudio("feast_happy"), "feast_happy");
  assert.equal(mapLogicalExpressionToStudio("feast_full"), "feast_full");

  const patch = buildAvatarPartsPatch(["prop_feast_bowl_plain", "arm_both_onigiri"]);
  assert.equal(patch.prop_feast_bowl_plain, true);
  assert.equal(patch.prop_golden_onigiri, false);
  assert.equal(patch.arm_both_onigiri, true);
  assert.equal(patch.arm_R, false);
  assert.equal(patch.arm_L, false);
  assert.equal(patch.arm_R_chopsticks, false);
  assert.equal(patch.headdress_top_hat, true);

  // Clearing props explicitly turns off chopsticks & paired arms and restores default host arms + top hat
  const clearPatch = buildAvatarPartsPatch([]);
  assert.equal(clearPatch.arm_R, true);
  assert.equal(clearPatch.arm_L, true);
  assert.equal(clearPatch.arm_R_chopsticks, false);
  assert.equal(clearPatch.arm_both_onigiri, false);
  assert.equal(clearPatch.arm_both_heart_glow, false);
  assert.equal(clearPatch.headdress_top_hat, true);

  // Feast bowl alone auto-switches right arm to chopsticks; headband hides top hat cleanly
  const eatPatch = buildAvatarPartsPatch(["prop_feast_bowl_plain"]);
  assert.equal(eatPatch.arm_R_chopsticks, true);
  assert.equal(eatPatch.arm_R, false);
  assert.equal(eatPatch.arm_L, true);

  const headbandPatch = buildAvatarPartsPatch(["prop_headband_ganbatte", "prop_glowstick_R", "prop_glowstick_L"]);
  assert.equal(headbandPatch.headdress_top_hat, false);
  assert.equal(headbandPatch.arm_R_cheer, true);
  assert.equal(headbandPatch.arm_L_cheer, true);

  assert.ok(MOTION_PRESETS.dance_groove.length >= 5);
  assert.ok(MOTION_PRESETS.hat_tip_bow.length >= 4);
  assert.ok(MOTION_PRESETS.feast_chew.length >= 4);
});

test("avatarBridge resolves primary client via primaryClientId (clientId/id) / clients[].primary and sends characterId in setState", async () => {
  const requests = [];
  const bridge = createAvatarBridge({
    studioUrl: "http://127.0.0.1:5182",
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      requests.push({ url, method: opts.method || "GET", body });
      if (url.endsWith("/api/agent/status")) {
        return {
          ok: true,
          json: async () => ({
            primaryClientId: "pet-2",
            clients: [
              {
                clientId: "studio-1",
                role: "studio",
                characterId: "onigiri_mc",
                availableCharacters: ["langcore", "onigiri_mc"],
                expressions: ["default"],
                props: []
              },
              {
                clientId: "pet-2",
                role: "pet",
                characterId: "langcore",
                availableCharacters: ["langcore", "onigiri_mc"],
                expressions: ["default", "happy", "shocked"],
                props: [{ id: "prop_golden_onigiri", visible: false }]
              }
            ]
          })
        };
      }
      return {
        ok: true,
        json: async () => ({ ok: true })
      };
    }
  });

  // studio-1 connected first (already onigiri_mc), pet-2 matches primaryClientId via clientId WITHOUT primary:true -> must inspect pet-2 and switch via characterId
  const status = await bridge.checkStatus({ force: true });
  assert.equal(status.online, true);
  assert.equal(status.characterId, "onigiri_mc");
  assert.deepEqual(status.expressions, ["default", "happy", "shocked"]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, "http://127.0.0.1:5182/api/agent/state");
  assert.deepEqual(requests[1].body, { characterId: "onigiri_mc" });

  // Also test legacy clients[].id matching without primary:true
  const bridgeLegacyId = createAvatarBridge({
    studioUrl: "http://127.0.0.1:5182",
    fetchImpl: async url => {
      if (url.endsWith("/api/agent/status")) {
        return {
          ok: true,
          json: async () => ({
            primaryClientId: "pet-legacy",
            clients: [
              { id: "studio-legacy", role: "studio", characterId: "langcore", expressions: ["default"] },
              {
                id: "pet-legacy",
                role: "pet",
                characterId: "onigiri_mc",
                availableCharacters: ["onigiri_mc"],
                expressions: ["default", "cry"]
              }
            ]
          })
        };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  const statusLegacyId = await bridgeLegacyId.checkStatus({ force: true });
  assert.equal(statusLegacyId.characterId, "onigiri_mc");
  assert.deepEqual(statusLegacyId.expressions, ["default", "cry"]);

  // Also test clients[].primary fallback when primaryClientId is absent
  const requestsNoId = [];
  const bridgePrimaryFlag = createAvatarBridge({
    studioUrl: "http://127.0.0.1:5182",
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      requestsNoId.push({ url, method: opts.method || "GET", body });
      if (url.endsWith("/api/agent/status")) {
        return {
          ok: true,
          json: async () => ({
            clients: [
              {
                role: "studio",
                primary: false,
                characterId: "langcore",
                availableCharacters: ["langcore"],
                expressions: ["default"]
              },
              {
                role: "pet",
                primary: true,
                characterId: "onigiri_mc",
                availableCharacters: ["langcore", "onigiri_mc"],
                expressions: ["default", "feast_happy"]
              }
            ]
          })
        };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    }
  });
  const statusFlag = await bridgePrimaryFlag.checkStatus({ force: true });
  assert.equal(statusFlag.characterId, "onigiri_mc");
  assert.deepEqual(statusFlag.expressions, ["default", "feast_happy"]);
  assert.equal(requestsNoId.length, 1);

  // setState accepts both { character } and { characterId } and always posts payload.characterId
  await bridge.setState({ character: "onigiri_mc", expression: "starry" });
  assert.deepEqual(requests[requests.length - 1].body, {
    expression: "surprised",
    characterId: "onigiri_mc"
  });

  await bridge.setState({ characterId: "onigiri_mc", state: "idle" });
  assert.deepEqual(requests[requests.length - 1].body, {
    state: "idle",
    characterId: "onigiri_mc"
  });
});

test("Studio facial channels and sleepy keep the exact accessory contract", () => {
  const { EYE_CHANNEL_VALUES, MOUTH_CHANNEL_VALUES } = require("./avatarBridge");
  assert.deepEqual(EYE_CHANNEL_VALUES, ["normal", "closed", "starry", "heart", "surprised", "cry", "money"]);
  assert.deepEqual(MOUTH_CHANNEL_VALUES, ["normal", "smile", "open", "pout", "yawn", "cry_wavy", "feast_drool"]);
  assert.ok(Object.isFrozen(EYE_CHANNEL_VALUES) && Object.isFrozen(MOUTH_CHANNEL_VALUES));
  assert.equal(mapLogicalExpressionToStudio("sleepy"), "sleepy");
  assert.equal(ALL_AVATAR_PROPS.length, 15);
});
