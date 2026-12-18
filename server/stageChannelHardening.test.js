const test = require("node:test");
const assert = require("node:assert/strict");
const { createStageChannel, validTrim } = require("./stageChannel");
const { VOICE_PROFILES } = require("./speechPlan");

const A = "stage-A", B = "stage-B";
const rejected = { ok: false, primary: false };
const released = { ok: true, primary: false };
const status = ["changed", "stage-status"];
const timeout = "主投影心跳逾時，請核對最後播放位置";
const departed = "主投影已離開，請核對最後播放位置";
const offline = revision => ({ connected: false, revision, lastSeen: null });

function loss(instanceId, stageId, seq, reason = timeout) {
  return [
    ["mc", { instanceId, stageId, type: "revoke", seq }],
    ["lost", reason],
    ["changed", "stage-lost"]
  ];
}

function createHarness(t, options = {}) {
  let now = options.startAt ?? 1000;
  const channels = [];
  const events = [];
  const activeIntervals = new Set();
  let setIntervalMock, clearIntervalMock;
  let cleaned = false;

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    // Node 22 runs after hooks before automatic mock restoration.
    try {
      for (const channel of channels) channel.close();
    } finally {
      clearIntervalMock?.mock.restore();
      setIntervalMock?.mock.restore();
      t.mock.reset();
    }
  }
  t.after(() => cleanup());

  if (!options.realTimers) {
    setIntervalMock = t.mock.method(globalThis, "setInterval", (fn, ms) => {
      const handle = {
        fn, ms, unrefCalled: 0, cleared: false,
        unref() { this.unrefCalled++; return this; }
      };
      activeIntervals.add(handle);
      return handle;
    });
    clearIntervalMock = t.mock.method(globalThis, "clearInterval", handle => {
      handle.cleared = true;
      activeIntervals.delete(handle);
    });
  }

  function create(leaseMs) {
    const channel = createStageChannel({
      now: () => now, leaseMs,
      emit: (name, message) => events.push([name, message]),
      changed: name => events.push(["changed", name]),
      onLost: reason => events.push(["lost", reason])
    });
    channels.push(channel);
    return channel;
  }
  function advance(ms) { now += ms; }
  function fireIntervals() {
    for (const handle of activeIntervals) {
      assert.equal(handle.ms, 500);
      handle.fn();
    }
  }
  return { create, advance, fireIntervals, cleanup, events, activeIntervals, setIntervalMock, clearIntervalMock };
}

function channelTest(name, run) {
  test(name, t => {
    const h = createHarness(t);
    try {
      run(h);
    } finally {
      h.cleanup();
    }
  });
}

test("validTrim accepts precisely the half-dB steps within ±6 dB", () => {
  for (let i = -12; i <= 12; i++) assert.equal(validTrim(i / 2), true, String(i / 2));
  assert.equal(validTrim(-0), true);
  for (const db of [-6.5, 6.5, 0.25, -0.1, 1 / 3, NaN, Infinity, -Infinity, "0", "3", null, undefined, {}]) {
    assert.equal(validTrim(db), false, String(db));
  }
});

channelTest("lease duration defaults and UUIDs are independent per channel", ({ create }) => {
  const ids = new Set();
  for (const value of [0, -1, -500, NaN, Infinity, -Infinity, "1000", null, undefined, 1500, 2500, 0.5]) {
    const expected = [1500, 2500, 0.5].includes(value) ? value : 5200;
    const lease = create(value).presence({ stageId: A });
    assert.equal(lease.leaseMs, expected, String(value));
    assert.equal(lease.leaseExpiresAt, 1000 + expected);
    assert.match(lease.instanceId, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
    assert.equal(ids.has(lease.instanceId), false);
    ids.add(lease.instanceId);
  }
});

for (const trigger of ["interval", "owns", "view", "send", "presence"]) {
  channelTest("lease expires at exactly 1000ms via " + trigger, ({ create, advance, fireIntervals, events }) => {
    const c = create(1000);
    const { instanceId, leaseId } = c.presence({ stageId: A, stats: { warning: "old", fps: 60 } });
    assert.equal(leaseId, 1);
    advance(999);
    fireIntervals();
    assert.equal(c.owns(A), true);
    assert.equal(c.view().connected, true);
    assert.equal(c.view().revision, 2);
    assert.deepEqual(events, [status]);
    advance(1);
    const expected = [status, ...loss(instanceId, A, 1)];
    switch (trigger) {
      case "interval": fireIntervals(); break;
      case "owns": assert.equal(c.owns(A), false); break;
      case "view": assert.deepEqual(c.view(), offline(3)); break;
      case "send": assert.equal(c.send("play", { cueId: "stale" }), 2); break;
      case "presence":
        assert.deepEqual(c.presence({ stageId: B }), {
          ok: true, primary: true, instanceId, leaseId: 2, leaseMs: 1000, leaseExpiresAt: 3000, seq: 1
        });
        expected.push(status);
        break;
    }
    assert.deepEqual(events, expected);
    if (trigger === "presence") {
      assert.deepEqual(c.view(), { ...defaults, connected: true, revision: 5, lastSeen: 2000 });
      assertSecondary(c, B, A, instanceId, "late", advance, events);
    } else {
      assert.deepEqual(c.view(), offline(3));
      if (trigger === "send") assert.equal(c.send("ping"), 3);
      for (let i = 0; i < 3; i++) {
        advance(500);
        fireIntervals();
      }
      assert.deepEqual(c.view(), offline(3));
      assert.deepEqual(events, expected);
    }
  });
}

channelTest("identical and numeric heartbeats renew quietly across jitter and old deadlines", h => {
  const c = h.create(1000);
  const stats = { warning: "steady", fps: 20 };
  const lease = c.presence({ stageId: A, stats });
  h.advance(-50);
  h.fireIntervals();
  assert.equal(c.owns(A), true);
  assert.equal(c.view().lastSeen, 1000);
  h.advance(550);
  assert.deepEqual(c.presence({ stageId: A, stats }), { ...lease, leaseExpiresAt: 2500 });
  assert.equal(c.view().lastSeen, 1500);
  h.advance(500);
  h.fireIntervals();
  assert.equal(c.owns(A), true);
  const updated = { ...stats, fps: 60, frameAgeMs: 8, stageP95: 15 };
  assert.deepEqual(c.presence({ stageId: A, stats: updated }), { ...lease, leaseExpiresAt: 3000 });
  h.advance(999);
  assert.deepEqual(c.view(), { ...defaults, ...updated, connected: true, revision: 2, lastSeen: 2000 });
  assert.deepEqual(h.events, [status]);
  h.advance(1);
  assert.deepEqual(c.view(), offline(3));
  assert.deepEqual(h.events, [status, ...loss(lease.instanceId, A, 1)]);
});

function assertSecondary(c, owner, other, instanceId, warning, advance, events) {
  const before = structuredClone(c.view());
  const count = events.length;
  advance(10);
  assert.deepEqual(c.presence({ stageId: other, stats: { audioReady: true, warning } }),
    { ...released, instanceId });
  assert.deepEqual(c.view(), before);
  assert.deepEqual(c.presence({ stageId: other, release: true }), released);
  assert.equal(c.owns(other), false);
  assert.equal(c.owns(owner), true);
  assert.deepEqual(c.view(), before);
  assert.equal(events.length, count);
}

channelTest("secondary and stale stages cannot preempt, update or release a primary", h => {
  const c = h.create();
  const { instanceId, leaseId } = c.presence({ stageId: A, stats: { warning: "owner" } });
  assert.equal(leaseId, 1);
  assertSecondary(c, A, B, instanceId, "hijack", h.advance, h.events);
  assert.deepEqual(c.presence({ stageId: A, release: true }), released);
  assert.deepEqual(c.view(), offline(3));
  const expected = [status, ...loss(instanceId, A, 1, departed)];
  assert.deepEqual(h.events, expected);
  assert.deepEqual(c.presence({ stageId: A, release: true }), released);
  assert.deepEqual(h.events, expected);
  assert.equal(c.presence({ stageId: B, stats: { warning: "new" } }).leaseId, 2);
  assertSecondary(c, B, A, instanceId, "late", h.advance, h.events);
  assert.deepEqual(c.presence({ stageId: B, release: true }), released);
  assert.equal(c.presence({ stageId: A }).leaseId, 3);
  assert.deepEqual(h.events, [...expected, status, ...loss(instanceId, B, 2, departed), status]);
});

channelTest("only literal observer flags suppress a new claim and neither releases an owner", h => {
  for (const flags of [{ preview: "yes" }, { claim: 0 }]) {
    const c = h.create();
    h.events.length = 0;
    const observer = c.presence({ stageId: "preview-1", preview: true });
    assert.deepEqual(observer, { ...released, instanceId: observer.instanceId });
    assert.deepEqual(c.presence({ stageId: "observer-1", claim: false }), observer);
    assert.deepEqual(c.view(), offline(0));
    assert.deepEqual(h.events, []);
    const lease = c.presence({ stageId: A, ...flags });
    assert.equal(lease.primary, true);
    assert.equal(lease.instanceId, observer.instanceId);
    for (const option of [{ preview: true }, { claim: false }]) {
      assert.deepEqual(c.presence({ stageId: A, ...option }), lease);
      assert.equal(c.owns(A), true);
    }
    assert.deepEqual(h.events, [status]);
  }
});

channelTest("commands reserve offline sequences and protect the primary envelope", ({ create, events }) => {
  const c = create();
  assert.equal(c.send("ping"), 1);
  assert.equal(c.send("ping", null), 2);
  assert.deepEqual(events, []);
  const { instanceId, seq } = c.presence({ stageId: B });
  assert.equal(seq, 2);
  for (const id of [null, undefined, "", 0, 123, {}, A]) assert.equal(c.owns(id), false);
  assert.equal(c.send("play", { cueId: "c1", stageId: A, instanceId: "spoof", type: "evil", seq: 999 }), 3);
  assert.equal(c.send("ping"), 4);
  assert.equal(c.send("ping", null), 5);
  assert.deepEqual(events, [status,
    ["mc", { instanceId, stageId: B, type: "play", cueId: "c1", seq: 3 }],
    ["mc", { instanceId, stageId: B, type: "ping", seq: 4 }],
    ["mc", { instanceId, stageId: B, type: "ping", seq: 5 }]
  ]);
});

channelTest("invalid presence leaves empty and occupied channels unchanged", h => {
  const badIds = ["", " ", "stage A", "stage\nA", "../stage", "a/b", "a\\b", "stage.1", "主投影",
    "stage:1", 123, null, {}, ["stage-A"], "a".repeat(91)];
  const inputs = [null, undefined, false, true, 0, 42, A, [], {}, ...badIds.map(stageId => ({ stageId }))];
  for (const stageId of ["a", "Az0_-".repeat(18)]) {
    const c = h.create();
    h.events.length = 0;
    for (const owned of [false, true]) {
      if (owned) {
        assert.equal(c.presence({ stageId, stats: { audioReady: true } }).primary, true);
        h.advance(1);
      }
      const before = structuredClone(c.view());
      for (const input of inputs) {
        assert.deepEqual(c.presence(input), rejected);
        assert.deepEqual(c.view(), before);
        assert.equal(c.owns(stageId), owned);
      }
      assert.deepEqual(h.events, owned ? [status] : []);
    }
  }
});

const flags = ["audioReady", "rigReady", "cameraActive", "liveReady", "silent"];
const texts = ["warning", "cameraWarning", "output", "voiceDevice", "engine", "cameraState",
  "cameraMode", "phase", "trackerPreload", "requestedDelegate"];
const numbers = ["fps", "cameraFps", "frameAgeMs", "dropped", "audioLatencyMs", "p95", "maxFrame",
  "stalls", "p99", "glitches", "vcMs", "vcPeakMs", "maxGapMs", "queueDrops", "reserveMs",
  "faceAgeMs", "leftHandAgeMs", "rightHandAgeMs", "leftFootAgeMs", "rightFootAgeMs", "poseAgeMs",
  "stageFps", "stageP95", "stageP99", "stageMax", "stageStalls", "poseFps", "handFps", "faceFps"];
const fill = (keys, value) => Object.fromEntries(keys.map(key => [key, value]));
const defaults = {
  ...fill(flags, false), ...fill(texts, ""), devices: [],
  selected: { input: "", output: "", camera: "" }, trimRevision: "", voiceTrim: {}
};

function statsTest(name, run) {
  channelTest(name, ({ create }) => {
    const c = create();
    run((stats, expected = {}) => {
      assert.equal(c.presence({ stageId: A, stats }).primary, true);
      const { revision, ...view } = c.view();
      assert.deepEqual(view, { ...defaults, ...expected, connected: true, lastSeen: 1000 });
    });
  });
}

statsTest("malformed stats reset prior values and unknown keys are stripped", check => {
  for (const bad of [null, undefined, "bad", 123, []]) {
    const stats = { warning: "old", audioReady: true, fps: 60 };
    check(stats, stats);
    check(bad);
  }
  check({ unknown: "x", connected: false, lastSeen: 10, stageId: B });
});

statsTest("flags require true and text is coerced and capped at 160", check => {
  check(fill(flags, true), fill(flags, true));
  for (const value of ["true", 1, {}, [], null]) check(fill(flags, value));
  for (const value of [false, "", 0, null, undefined, NaN]) check(fill(texts, value));
  check(fill(texts, 42), fill(texts, "42"));
  check(fill(texts, "x".repeat(161)), fill(texts, "x".repeat(160)));
});

statsTest("metrics clamp, round to tenths and omit non-finite or non-numeric input", check => {
  for (const [input, output] of [[-2, 0], [12.34, 12.3], [12.35, 12.4]]) {
    check(fill(numbers, input), fill(numbers, output));
  }
  for (const value of [NaN, Infinity, -Infinity, "60", null, {}]) check(fill(numbers, value));
});

const longId = "i".repeat(180);
const mic = { kind: "audioinput", id: "mic", label: "Microphone" };
statsTest("device validation precedes the 48-device cap and bounds IDs and labels", check => {
  check({ devices: mic });
  const valid = [mic, { kind: "audiooutput", id: "out", label: "" },
    { kind: "videoinput", id: longId, label: "l".repeat(80) }];
  const extra = Array.from({ length: 48 }, (_, i) => ({ ...mic, id: String(i) }));
  check({ devices: [
    null, false, 1, "mic", { ...mic, kind: "midi" }, { ...mic, kind: "speaker" }, { ...mic, id: 1 },
    { ...mic, extra: true }, { kind: "audiooutput", id: "out" },
    { kind: "videoinput", id: longId + "!", label: "l".repeat(81) }, ...extra
  ] }, { devices: [...valid, ...extra.slice(0, 45)] });
});

statsTest("selected IDs are bounded and only boolean aecNs survives", check => {
  const keys = ["input", "output", "camera"];
  for (const aecNs of [true, false, "true", 1, null]) {
    const selected = fill(keys, longId);
    if (typeof aecNs === "boolean") selected.aecNs = aecNs;
    check({ selected: { ...fill(keys, longId + "!"), aecNs } }, { selected });
  }
});

statsTest("delegates retain only known trackers with exact GPU or CPU values", check => {
  for (const delegates of [null, {}, "GPU", 1, { face: "gpu", pose: "WASM", unknown: "GPU" }]) {
    check({ delegates });
  }
  for (const value of ["GPU", "CPU"]) {
    const delegates = fill(["face", "hand", "pose"], value);
    check({ delegates: { ...delegates, unknown: "CPU" } }, { delegates });
  }
});

const hash = "abc012ef".repeat(2);
const invalidVoices = ["unknown", "toString", "constructor", "__proto__"];
statsTest("voice IDs require an own profile and a 16–64 digit hex revision", check => {
  for (const profileVoiceId of ["female_lively", "female_warm", "male_host"]) {
    assert.ok(Object.hasOwn(VOICE_PROFILES, profileVoiceId));
    for (const profileRevision of [hash, hash.repeat(2), hash.repeat(4)]) {
      check({ profileRevision: profileRevision.toUpperCase(), profileVoiceId }, { profileRevision, profileVoiceId });
    }
  }
  for (const profileRevision of [hash.slice(1), hash.repeat(4) + "a", "g".repeat(16), 123, null, [hash], undefined]) {
    check({ profileRevision, profileVoiceId: "male_host" });
  }
  for (const profileVoiceId of [...invalidVoices, ["male_host"], 123]) {
    check({ profileRevision: hash, profileVoiceId }, { profileRevision: hash });
  }
});

const selected = { ...defaults.selected, input: "mic" };
statsTest("voice trim requires a selected input, revision, known voice and valid gain", check => {
  const voiceTrim = { female_lively: -6, female_warm: 0, male_host: 5.5 };
  const base = { selected, trimRevision: "r".repeat(80) };
  check({ selected, trimRevision: base.trimRevision + "!", voiceTrim: { ...voiceTrim, ...fill(invalidVoices, 1) } },
    { ...base, voiceTrim });
  for (const db of [-6.5, 6.5, 0.25, NaN, "3"]) {
    check({ ...base, voiceTrim: { female_warm: 1, male_host: db } }, { ...base, voiceTrim: { female_warm: 1 } });
  }
  check({ ...base, selected: { input: "" }, voiceTrim }, { trimRevision: base.trimRevision });
  check({ ...base, voiceTrim }, { ...base, voiceTrim });
  for (const trimRevision of ["", 123, null]) check({ selected, trimRevision, voiceTrim }, { selected });
});

channelTest("each tracked field independently increments revision and signals status once", h => {
  const c = h.create();
  const stats = {};
  c.presence({ stageId: A, stats });
  const changes = {
    ...fill(flags, true), ...fill(texts, "new"), devices: [mic], selected, delegates: { face: "GPU" },
    profileRevision: hash, profileVoiceId: "male_host", trimRevision: "v1", voiceTrim: { male_host: -2 }
  };
  for (const [key, value] of Object.entries(changes)) {
    const revision = c.view().revision;
    h.events.length = 0;
    stats[key] = value;
    c.presence({ stageId: A, stats });
    assert.equal(c.view().revision, revision + 1, key);
    assert.deepEqual(h.events, [status], key);
    c.presence({ stageId: A, stats: structuredClone(stats) });
    assert.equal(c.view().revision, revision + 1, key);
    assert.deepEqual(h.events, [status], key);
  }
});

channelTest("close clears one unref'ed interval and fences commands, claims and racing ticks", h => {
  const c = h.create();
  const [handle] = h.activeIntervals;
  assert.equal(h.setIntervalMock.mock.callCount(), 1);
  assert.equal(typeof handle.fn, "function");
  assert.deepEqual(h.setIntervalMock.mock.calls[0].arguments, [handle.fn, 500]);
  assert.equal(handle.unrefCalled, 1);
  assert.equal(handle.cleared, false);
  c.presence({ stageId: A, stats: { fps: 60, audioReady: true } });
  assert.equal(c.send("ping"), 1);
  const revision = c.view().revision;
  h.events.length = 0;
  c.close();
  assert.equal(handle.cleared, true);
  assert.equal(h.activeIntervals.size, 0);
  assert.deepEqual(c.view(), offline(revision));
  c.close();
  assert.equal(h.clearIntervalMock.mock.callCount(), 1);
  assert.equal(h.clearIntervalMock.mock.calls[0].arguments[0], handle);
  assert.equal(c.owns(A), false);
  assert.deepEqual(c.presence({ stageId: "stage-new" }), rejected);
  assert.deepEqual(c.presence({ stageId: A, release: true }), rejected);
  assert.equal(c.send("play", { cueId: "late" }), 1);
  h.advance(10000);
  handle.fn();
  assert.deepEqual(c.view(), offline(revision));
  assert.deepEqual(h.events, []);
});

channelTest("50 expiry and takeover cycles leave no active intervals", h => {
  for (let i = 0; i < 50; i++) {
    const c = h.create(1000);
    assert.equal(h.activeIntervals.size, 1);
    const { instanceId } = c.presence({ stageId: A });
    h.advance(1000);
    h.fireIntervals();
    assert.deepEqual(h.events, [status, ...loss(instanceId, A, 1)]);
    assert.equal(c.presence({ stageId: B }).leaseId, 2);
    assert.equal(c.owns(B), true);
    c.close();
    assert.equal(h.activeIntervals.size, 0);
    assert.deepEqual(h.events.splice(0), [status, ...loss(instanceId, A, 1), status]);
  }
  assert.equal(h.clearIntervalMock.mock.callCount(), 50);
});

test("real Node intervals start and shut down cleanly across multiple channels", t => {
  const h = createHarness(t, { realTimers: true });
  const channels = [];
  try {
    for (let i = 0; i < 5; i++) {
      const c = h.create();
      channels.push(c);
      assert.equal(c.presence({ stageId: A }).primary, true);
      assert.equal(c.owns(A), true);
      assert.equal(c.send("ping"), 1);
    }
  } finally {
    h.cleanup();
  }
  for (const c of channels) assert.deepEqual(c.view(), offline(2));
  assert.equal(h.events.length, 10);
});
