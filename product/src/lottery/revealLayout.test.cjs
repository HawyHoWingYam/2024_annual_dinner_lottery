const test = require("node:test");
const assert = require("node:assert/strict");
const { revealLayoutForCount, awardLayoutForCount } = require("./revealLayout.cjs");

test("reveal layout has descending-size variants for one through five and ten winners", () => {
  for (const count of [1, 2, 3, 4, 5, 10]) {
    assert.equal(revealLayoutForCount(count), String(count));
  }
});

test("unspecified winner counts retain the responsive layout", () => {
  for (const count of [0, 6, 7, 8, 9, 11]) {
    assert.equal(revealLayoutForCount(count), null);
  }
});

test("award layout supports all counts from 1 to 12 and dense fallback above 12", () => {
  assert.equal(awardLayoutForCount(0), null);
  for (let i = 1; i <= 12; i += 1) {
    assert.equal(awardLayoutForCount(i), String(i));
  }
  assert.equal(awardLayoutForCount(15), "dense");
});

test("all four video corners and either host side leave every award card its own visible cell", () => {
  const { projectionLayout } = require("./revealLayout.cjs");
  const media = ["corner-left", "corner-right", "hidden", "reveal-single-side"].map(slot => ({slot}));
  for (const corner of ["top-left", "top-right", "bottom-left", "bottom-right"]) {
    for (const cornerSize of ["sm", "md", "lg"]) {
      media.push({ video:{ active:true, mode:"corner", corner, cornerSize } });
    }
  }
  for (const [width, height] of [[1024,768],[1280,720],[1440,810],[1920,1080],[3840,2160]]) {
    for (const target of media) {
      for (const notes of [false, true]) {
        for (const count of [1,2,3,4,5,6,7,8,9,10,11,12]) {
          const m = projectionLayout({ width, height, count, notes, ...target });
          const rows = Math.ceil(count / m.columns);
          assert.ok(m.ball >= 87);
          assert.ok(m.ball * m.columns + (m.columns - 1) * m.gap <= width - m.left - m.right - width * .035);
          assert.ok(rows * (m.ball * (notes ? 1.095 : .925) + (notes ? 9 : 0)) + (rows-1)*m.gap <= height*.80);
          if (target.video) {
            assert.equal(m.lane, m.clip + 2 * m.margin);
            assert.equal(m.left > 0, target.video.corner.endsWith("left"));
          } else if (target.slot !== "hidden") {
            assert.ok(m.lane > 480 * m.scale);
            assert.equal(m.left > 0, target.slot === "corner-left");
          }
        }
      }
    }
  }
});
