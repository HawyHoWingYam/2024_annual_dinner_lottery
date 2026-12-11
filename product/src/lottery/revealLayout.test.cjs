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
