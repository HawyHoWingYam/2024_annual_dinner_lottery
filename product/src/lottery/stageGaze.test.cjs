const test = require("node:test");
const assert = require("node:assert/strict");
const { stageGaze } = require("./stageGaze.cjs");

const viewport = { innerWidth: 1440, innerHeight: 810 };
const box = (left, top, width, height) => ({ getBoundingClientRect: () => ({ left, top, width, height }) });
const left = box(10, 410, 270, 360);
const right = box(1160, 410, 270, 360);
const noLayout = new Proxy({}, { get() { assert.fail("Unexpected layout read"); } });

test("both sides glance inward while resting and after an introduction without any layout reads", () => {
  for (const showingResults of [false, true]) {
    const positions = new Set();
    for (let timeMs = 0; timeMs <= 30000; timeMs += 55) {
      const input = { showingResults, timeMs, viewport: noLayout, actor: noLayout };
      const l = stageGaze({ ...input, slot: "corner-left" });
      const r = stageGaze({ ...input, slot: "corner-right" });
      assert.ok(l.x > 0 && l.x < .4);
      assert.equal(l.x, -r.x);
      assert.equal(l.y, r.y);
      assert.ok(Math.abs(l.y) < .3);
      positions.add(l.x.toFixed(2));
    }
    assert.ok(positions.size > 5);
  }
  for (const slot of ["standby", "reveal-single-side", "award-cover-side"]) {
    assert.ok(stageGaze({ slot, timeMs: 1, actor: noLayout, viewport: noLayout }).x < 0);
  }
});

test("results take precedence over a paused worker or rack on either side of the draw", () => {
  for (const [slot, sign] of [["corner-left", 1], ["corner-right", -1]]) {
    const input = { slot, timeMs: 1250, actor: noLayout, viewport: noLayout, worker: noLayout };
    for (const exchanging of [false, true]) {
      const gaze = stageGaze({ ...input, showingResults: true, exchanging });
      assert.ok(gaze.x * sign > .3 && gaze.y > 0);
    }
    assert.deepEqual(stageGaze({ ...input, exchanging: true }), { x: sign * .38, y: -.48 });
    assert.deepEqual(stageGaze({ ...input, roof: true }), { x: sign * .22, y: .82 });
  }
  assert.deepEqual(stageGaze({ slot: "roof-hype", card: noLayout }), { x: -.22, y: .82 });
});

test("an active name follows actual rendered centres across page and viewport changes", () => {
  let reads = 0;
  let position = { left: 550, top: 205, width: 220, height: 180 };
  const card = { getBoundingClientRect() { reads++; return position; } };
  const input = { actor:left, viewport, card, showingResults:true, timeMs:0, worker:noLayout };
  const first = stageGaze(input);
  assert.equal(first.x, (660 - 145) / (1440 * .65));
  assert.equal(first.y, (572 - 295) / (810 * .65));
  position = { left: 350, top: 590, width: 220, height: 150 };
  const next = stageGaze({ ...input, actor:right, viewport:{innerWidth:1024,innerHeight:768} });
  assert.equal(next.x, -.95);
  assert.ok(next.y < 0);
  assert.equal(reads, 2);
});

test("a moving worker remains a live target with mirrored travel limits", () => {
  const worker = box(630, 570, 180, 200);
  const first = stageGaze({ slot:"corner-left", viewport, actor:left, worker });
  const second = stageGaze({ slot:"corner-right", viewport, actor:right, worker });
  assert.equal(first.x, (720 - 145) / (1440 * .6));
  assert.equal(first.x, -second.x);
  assert.equal(second.y, -.12);
  assert.equal(stageGaze({ slot:"corner-left", viewport, actor:left, worker:right }).x, .9);
  assert.equal(stageGaze({ slot:"corner-right", viewport, actor:right, worker:left }).x, -.9);
});

test("cached plain rect objects match live getBoundingClientRect calculations with zero DOM reads", () => {
  const actorRect = { left: 10, top: 410, width: 270, height: 360 };
  const cardRect = { left: 550, top: 205, width: 220, height: 180 };
  const workerRect = { left: 630, top: 570, width: 180, height: 200 };

  const cardGaze = stageGaze({ actor: actorRect, viewport, card: cardRect, showingResults: true, timeMs: 0, worker: noLayout });
  const cardLive = stageGaze({ actor: left, viewport, card: box(550, 205, 220, 180), showingResults: true, timeMs: 0, worker: noLayout });
  assert.deepEqual(cardGaze, cardLive);

  const workerGaze = stageGaze({ slot: "corner-left", viewport, actor: actorRect, worker: workerRect });
  const workerLive = stageGaze({ slot: "corner-left", viewport, actor: left, worker: box(630, 570, 180, 200) });
  assert.deepEqual(workerGaze, workerLive);
});
