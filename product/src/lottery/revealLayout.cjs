function revealLayoutForCount(count) {
  return [1, 2, 3, 4, 5, 10].includes(count) ? String(count) : null;
}

function awardLayoutForCount(count) {
  if (!Number.isInteger(count) || count <= 0) return null;
  if (count <= 12) return String(count);
  return "dense";
}

module.exports = { revealLayoutForCount, awardLayoutForCount };
