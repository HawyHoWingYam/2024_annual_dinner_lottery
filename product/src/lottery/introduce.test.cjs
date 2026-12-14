const test = require("node:test");
const assert = require("node:assert/strict");
const { MOTION_PRESETS } = require("../../../server/avatarBridge.js");
const { aimIntroduction, presentationKeyframes } = require("./introduce.cjs");

const frames = MOTION_PRESETS.introduce;
const visual = { motionPreset: "introduce", keyframes: frames };
const box = (left, top, width = 120, height = 40) => ({ left, top, width, height });
const right = box(1160, 410, 270, 360);
const left = box(10, 410, 270, 360);
const aim = (actor, labels) => aimIntroduction(frames, actor, labels, 1440, 810);

test("single award turns towards its label from either side, including above and below", () => {
  for (const actor of [left, right]) {
    for (const top of [190, 635]) {
      const p = aim(actor, [box(660, top)])[1].params;
      assert.equal(Math.sign(p.ParamAngleX), actor === left ? 1 : -1);
      assert.equal(Math.sign(p.ParamAngleY), top === 190 ? 1 : -1);
      assert.equal(Math.sign(p.ParamEyeBallX), Math.sign(p.ParamAngleX));
      assert.equal(Math.sign(p.ParamEyeBallY), Math.sign(p.ParamAngleY));
      assert.equal(Math.sign(p.ParamBodyAngleZ), Math.sign(p.ParamAngleX));
      for (const {params} of aim(actor, [box(660, top)]).slice(1, -1)) {
        for (const key of ["ParamAngleZ", "ParamBodyAngleX", "ParamBodyAngleZ", "ParamEyeBallX"]) {
          assert.equal(Math.sign(params[key]), Math.sign(p.ParamAngleX), key);
        }
      }
    }
  }
});

test("ten labels have equal weight regardless of order and text length", () => {
  const labels = Array.from({ length: 10 }, (_, i) => box(100 + (i % 5) * 190, i < 5 ? 200 : 460));
  labels[1] = box(260, 200, 180); // wider title with the same centre
  assert.deepEqual(aim(right, labels), aim(right, [box(480, 330)]));
  assert.deepEqual(aim(left, labels), aim(left, labels.reverse()));
});

test("empty stage uses viewport centre, hidden actor or unusable viewport preserves the cue", () => {
  assert.deepEqual(aim(right, []), aim(right, [box(660, 385)]));
  assert.equal(aim(null, []), frames);
  assert.equal(aimIntroduction(frames, right, [], 0, 0), frames);
});

test("keep the same timing, arms and return to neutral without changing the original or compounding on replay", () => {
  const before = JSON.stringify(frames);
  const result = aim(right, [box(0, 0)]);
  assert.equal(JSON.stringify(frames), before);
  assert.deepEqual(aim(left, [box(1250, 0)])[1].params.ParamAngleX, frames[1].params.ParamAngleX);
  for (const [i, { params, ...timing }] of result.entries()) {
    const { params: original, ...originalTiming } = frames[i];
    assert.deepEqual(timing, originalTiming);
    assert.equal(params.ParamArmL, original.ParamArmL);
    assert.equal(params.ParamArmR, original.ParamArmR);
    if (i > 0) {
      assert.ok(Math.abs(params.ParamAngleX) <= original.ParamAngleX);
      assert.ok(Math.abs(params.ParamEyeBallX) <= original.ParamEyeBallX);
    }
  }
  for (const key of ["ParamAngleX", "ParamAngleY", "ParamAngleZ", "ParamEyeBallX", "ParamEyeBallY", "ParamBodyAngleX", "ParamBodyAngleZ"]) {
    assert.equal(result.at(-1).params[key], 0);
  }
});

test("camera, names, live audio and unrelated gestures need no layout reads", () => {
  for (const input of [{ ...visual, nameReading: true }, { ...visual, live: true },
    { motionPreset: "photo", keyframes: MOTION_PRESETS.photo }, {}, { ...visual, keyframes: [] }]) {
    assert.equal(presentationKeyframes(input, null, false), input.keyframes);
  }
  assert.equal(presentationKeyframes(visual, null, true), frames);
});

test("a visible highlighted name wins, then visible names, then the cover or empty stage", () => {
  const node = rect => ({ getBoundingClientRect: () => rect });
  const highlighted = node(box(810, 400));
  const visible = node(box(320, 260));
  const title = node(box(570, 110, 300));
  const grid = { querySelector: () => highlighted, querySelectorAll: () => [highlighted, visible, node(box(0, 0, 0))] };
  let cover = false;
  const award = { querySelector: s => s.includes("awardGrid") ? (cover ? null : grid) : title };
  const iframe = { ...node(right), ownerDocument: { defaultView: { innerWidth: 1440, innerHeight: 810 },
    querySelector: s => s.includes("awardMoment") ? award : null } };
  const result = () => presentationKeyframes(visual, iframe, false);
  assert.deepEqual(result(), aim(right, [highlighted.getBoundingClientRect()]));
  highlighted.checkVisibility = () => false;
  assert.deepEqual(result(), aim(right, [visible.getBoundingClientRect()]));
  cover = true;
  assert.deepEqual(result(), aim(right, [title.getBoundingClientRect()]));
  iframe.ownerDocument.querySelector = () => null;
  assert.deepEqual(result(), aim(right, []));
});
