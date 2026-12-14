const test = require("node:test");
const assert = require("node:assert/strict");
const { frameMeter } = require("./frameMeter.cjs");

function fake() {
  const stats = {};
  let paint, change, announcements = 0;
  const doc = { hidden: false, addEventListener(event, fn) {
    assert.equal(event, "visibilitychange");
    change = fn;
  }};
  frameMeter(stats, () => { announcements++; }, doc, callback => { paint = callback; });
  return {stats, tick: t => paint(t), get announcements() { return announcements; },
    hide(hidden) { doc.hidden = hidden; change(); }};
}

test("slow page startup does not publish a single-frame percentile", () => {
  const f = fake();
  f.tick(4800);
  f.tick(4880);
  f.tick(4880);
  f.tick(4870);
  assert.deepEqual(f.stats, {});
  for (let t = 4900; t <= 6300; t += 20) f.tick(t);
  assert.equal(f.stats.stageP95, 20);
  assert.equal(f.stats.stageMax, 80);
  assert.equal(f.stats.stageFps, 72 * 1000 / 1500);
});

test("hidden time is excluded, stale warnings clear and visible stalls remain counted", () => {
  const f = fake();
  for (let t = 0; t <= 1500; t += 50) f.tick(t);
  assert.equal(f.stats.stageP95, 50);
  f.tick(1750);
  f.hide(true);
  f.tick(15000);
  assert.equal(f.stats.stageP95, undefined);
  f.hide(false);
  f.tick(30000);
  f.tick(31600);
  assert.equal(f.stats.stageP95, 1600);
  assert.equal(f.stats.stageMax, 1600);
  assert.equal(f.stats.stageStalls, 2);
  assert.equal(f.announcements, 2);
  for (let t = 31620; t <= 33100; t += 20) f.tick(t);
  assert.equal(f.stats.stageP99, 20);
  assert.equal(f.stats.stageFps, 50);
  assert.equal(f.stats.stageStalls, 2);
});
