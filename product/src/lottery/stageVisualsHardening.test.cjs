const test = require("node:test");
const assert = require("node:assert/strict");
const { projectionLayout, revealLayoutForCount, awardLayoutForCount } = require("./revealLayout.cjs");
const { stageGaze } = require("./stageGaze.cjs");
const { aimIntroduction, presentationKeyframes } = require("./introduce.cjs");
const { createNameTicker, nextSlotIndex, SLOT_COUNT } = require("./logisticsModel.cjs");
const timing = require("./animationConfig.cjs");
const stage = require("./stageStateMachine.cjs");
const { MOTION_PRESETS } = require("../../../server/avatarBridge.js");

const frames = MOTION_PRESETS.introduce;
const original = structuredClone(frames);
const visual = { motionPreset: "introduce", keyframes: frames };
const actor = { left: 10, top: 400, width: 240, height: 320 };
const target = { left: 900, top: 120, width: 100, height: 40 };
const empty = { ...actor, width: 0, height: 0 };
const malformed = { ...actor, top: NaN };
const viewport = { innerWidth: 1920, innerHeight: 1080 };
const corner = { active: true, mode: "corner", corner: "bottom-left", cornerSize: "lg" };

function checkLayout(layout) {
  for (const [key, value] of Object.entries(layout)) {
    assert.ok(Number.isFinite(value) && value >= 0, key);
  }
  assert.ok(layout.ball >= 1 && layout.columns >= 1);
}

test("projection stays finite through hidden, invalid and cramped viewports", () => {
  checkLayout(projectionLayout());
  checkLayout(projectionLayout(null));
  for (const [width, height] of [[0, 0], [0, 1080], [3840, 0], [1, 1], [320, 240],
    [NaN, 1080], [1920, Infinity], [-1920, -1080]]) {
    for (const count of [0, -5, NaN, Infinity, .5, 1, 5, 10, 25]) {
      for (const slot of ["hidden", "corner-left", "corner-right", "reveal-single-side"]) {
        for (const video of [null, corner]) {
          for (const notes of [true, false]) {
            const layout = projectionLayout({ width, height, count, slot, video, notes });
            checkLayout(layout);
            if (width === 1 || width === 320) continue;
            const columns = [5, 10, 25].includes(count) ? 5 : 1;
            assert.deepEqual(layout, { left: 0, right: 0, columns, gap: 0, clip: 0,
              margin: 0, offset: 0, ball: 1, scale: 0, lane: 0 });
          }
        }
      }
    }
  }
});

test("1080p and 4K layouts survive repeated zero-size transitions exactly", () => {
  for (const video of [null, corner]) {
    const layout = scale => projectionLayout({ width: 1920 * scale, height: 1080 * scale,
      count: 25, notes: true, slot: "corner-right", video });
    const baseline = [layout(0), layout(1), layout(2)];
    baseline.forEach(checkLayout);
    assert.notDeepEqual(baseline[1], baseline[2]);
    for (let i = 0; i < 200; i++) {
      for (const scale of [1, 0, 2, 0, 1]) assert.deepEqual(layout(scale), baseline[scale]);
    }
  }
});

test("layout selectors reject invalid counts and reserve dense layouts for awards", () => {
  for (const count of [NaN, Infinity, -1, 0, 2.5, 13.5]) {
    assert.equal(revealLayoutForCount(count), null);
    assert.equal(awardLayoutForCount(count), null);
  }
  assert.equal(revealLayoutForCount(13), null);
  assert.equal(awardLayoutForCount(13), "dense");
});

function gaze(opts) {
  const result = stageGaze(opts);
  for (const value of [result.x, result.y]) assert.ok(Number.isFinite(value) && Math.abs(value) <= 1);
  return result;
}

test("invalid gaze measurements fall through in priority order", () => {
  assert.deepEqual(stageGaze(), gaze(null));
  for (const timeMs of [NaN, undefined, Infinity]) {
    for (const invalid of [empty, malformed, { ...target, width: Infinity }, { getBoundingClientRect: () => null }]) {
      const base = { actor, viewport, timeMs };
      assert.deepEqual(gaze({ ...base, worker: invalid }), gaze({ timeMs: 0 }));
      for (const fallback of [{ showingResults: true }, { exchanging: true }, {}]) {
        const expected = gaze({ ...fallback, timeMs: 0 });
        assert.deepEqual(gaze({ ...base, ...fallback, card: invalid }), expected);
        assert.deepEqual(gaze({ ...base, ...fallback, card: target, actor: null }), expected);
      }
    }
    for (const view of [null, { innerWidth: 0, innerHeight: 0 }, { innerWidth: NaN, innerHeight: Infinity }]) {
      const base = { actor, viewport: view, timeMs };
      assert.deepEqual(gaze({ ...base, card: target, showingResults: true }), gaze({ showingResults: true }));
      assert.deepEqual(gaze({ ...base, worker: target }), gaze());
    }
    assert.deepEqual(gaze({ actor, card: target, viewport: { ...viewport, innerHeight: Infinity }, timeMs }), gaze());
  }
});

test("procedural gaze never reads layout", () => {
  const noLayout = new Proxy({}, { get() { assert.fail("unexpected layout read"); } });
  for (const mode of [{ roof: true }, { showingResults: true }, { exchanging: true }, {}]) {
    gaze({ ...mode, actor: noLayout, viewport: noLayout });
  }
});

function checkFrames(output) {
  assert.equal(output.length, frames.length);
  JSON.stringify(output, (key, value) => {
    if (typeof value === "number") assert.ok(Number.isFinite(value), key);
    return value;
  });
}

test("introductions tolerate detached documents, hidden actors and invalid labels", () => {
  assert.equal(presentationKeyframes(null, null), undefined);
  const ownerDocument = { defaultView: viewport };
  for (const iframe of [null, { ownerDocument: null }, { ownerDocument: { defaultView: null } },
    { ownerDocument }, { ownerDocument, getBoundingClientRect: () => empty },
    { ownerDocument, getBoundingClientRect: () => malformed }]) {
    assert.equal(presentationKeyframes(visual, iframe), frames);
  }
  for (const args of [[actor, [], Infinity, 1080], [actor, [], 1920, NaN],
    [empty, [], 1920, 1080], [malformed, [], 1920, 1080]]) {
    assert.equal(aimIntroduction(frames, ...args), frames);
  }
  assert.equal(aimIntroduction(null, actor, [], 1920, 1080), null);
  const aim = labels => aimIntroduction(frames, actor, labels, 1920, 1080);
  const mixed = aim([null, empty, target, malformed]);
  assert.deepEqual(mixed, aim([target]));
  assert.deepEqual(aim(null), aim([]));
  assert.notDeepEqual(mixed, aim(null));
  checkFrames(aim(null));
  checkFrames(mixed);
  checkFrames(frames);
  assert.deepEqual(frames, original);
});

test("200 complete rack rollovers stay bounded and tickers wrap", () => {
  assert.equal(SLOT_COUNT, 30);
  for (const invalid of [null, undefined, "Ada", { length: 7 }]) {
    assert.equal(createNameTicker(invalid).next(), null);
    assert.equal(nextSlotIndex(invalid), 0);
  }
  const filled = [];
  for (let i = 0; i < 6000; i++) {
    const index = nextSlotIndex(filled);
    assert.equal(index, i % 30);
    if (index === 0) filled.length = 0;
    const ticker = createNameTicker([i, i + 1]);
    filled[index] = ticker.next();
    assert.equal(ticker.next(), i + 1);
    assert.equal(ticker.next(), i);
    assert.ok(filled.length <= 30);
  }
  assert.equal(nextSlotIndex(filled), 0);
  assert.ok(Object.isFrozen(timing));
  assert.ok(Object.keys(timing).length > 0);
  for (const value of Object.values(timing)) assert.ok(Number.isFinite(value) && value > 0);
});

test("200 draw, reveal, panic, award and fullscreen cycles preserve ADR-0001", () => {
  const internal = { tier: "Grand", pool: "Office FT", ticketNo: "T-9999",
    participantId: "EMP-001", group: "Office", role: "FT", label: "特等獎" };
  const winners = [{ ...internal, name: "Ada" }];
  const avatar = { enabled: true, online: true, speakingText: "Ada", activeAwardHighlightIndex: 0 };
  let machine = stage.createStageMachine();
  const view = () => stage.resolveAvatarStageViewModel({
    stageState: stage.getEffectiveAvatarStageState(machine), phase: machine.phase,
    revealSubStage: "cards", revealWinnerCount: winners.length
  });
  function assertHidden() {
    const hidden = view();
    assert.equal(hidden.visible, false);
    assert.equal(hidden.pauseRender, true);
    assert.equal(hidden.slot, "hidden");
    assert.equal(hidden.speakingText, "");
    assert.equal(hidden.activeAwardHighlightIndex, -1);
    assert.equal(presentationKeyframes(visual, null), frames);
  }
  for (let i = 0; i < 200; i++) {
    const version = i * 4;
    const prize = { ...internal, itemName: "Camera " + i, count: 1, winners };
    const draw = { version, nextPrize: prize, avatar };
    machine = stage.receiveStageState(machine, draw).machine;
    const next = stage.formatNextDrawViewModel(machine.stageState);
    const reveal = stage.formatRevealViewModel(prize);
    assert.equal(next.itemName, prize.itemName);
    assert.equal(next.label, "");
    assert.equal(reveal.title, prize.itemName);
    const publicText = JSON.stringify([next, reveal]);
    assert.doesNotMatch(publicText, /"(tier|pool|ticketNo|participantId|group|role)":/);
    for (const token of Object.values(internal)) assert.ok(!publicText.includes(token), token);

    machine = stage.transitionPhase(machine, "drawing");
    assert.equal(view().slot, "roof-hype");
    machine = stage.transitionPhase(machine, "animating");
    const { slot, pauseRender } = view();
    assert.equal(slot, "reveal-single-side");
    assert.equal(pauseRender, false);
    const scale = 1 + i % 2;
    const width = 1920 * scale;
    const height = 1080 * scale;
    checkLayout(projectionLayout({ width, height, slot, count: winners.length }));
    gaze({ slot, actor, card: target, viewport: { innerWidth: width, innerHeight: height } });
    checkFrames(aimIntroduction(frames, actor, [target], width, height));

    const panic = { version: version + 1, avatar: { ...avatar, enabled: false } };
    const received = stage.receiveStageState(machine, panic);
    assert.equal(received.deferred, true);
    machine = received.machine;
    assertHidden();
    machine = stage.cancelStageReveal(machine);
    assert.equal(machine.phase, "standby");
    assert.equal(machine.pendingStageState, null);
    assertHidden();

    const award = { version: version + 2, avatar, stageMode: "award", award: { step: "reveal", winners } };
    machine = stage.receiveStageState(machine, award).machine;
    assert.equal(view().visible, true);
    assert.equal(view().activeAwardHighlightIndex, 0);
    machine = stage.receiveStageState(machine, { ...award, version: version + 3,
      video: { active: true, mode: "fullscreen" } }).machine;
    assertHidden();
  }
  assert.deepEqual(frames, original);
});
