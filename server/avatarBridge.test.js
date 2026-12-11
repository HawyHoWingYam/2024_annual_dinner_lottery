const test = require("node:test");
const assert = require("node:assert/strict");
const { createAvatarBridge } = require("./avatarBridge");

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
  assert.deepEqual(requests[1].body, { character: "onigiri_mc" });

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
});
