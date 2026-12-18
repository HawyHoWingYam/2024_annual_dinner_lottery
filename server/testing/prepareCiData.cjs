"use strict";

// Only a sparse, disposable checkout is a valid destination. Never read,
// replace or clean a locally supplied participant list, award or recording.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_DATA_DIR = path.resolve(__dirname, "../data");
const EXPECTED_ENTRIES = Object.freeze(["pool_quotas.csv", "prizes.csv"]);
const CI_GROUPS = Object.freeze([
  ["FACTORY", "FT", 105], ["FACTORY", "PT", 6], ["SHOP", "FT", 232], ["SHOP", "PT", 186],
  ["OFFICE", "FT", 76], ["OFFICE", "PT", 4], ["GUEST", "Guest", 91]
].map(Object.freeze));

function buildCiParticipantsRows() {
  const participants = ["ticket_no,participant_id,name,department,group,role,eligible"];
  for (const [group, role, count] of CI_GROUPS) {
    for (let i = 0; i < count; ++i) {
      const id = String(participants.length).padStart(4, "0");
      participants.push(["TKT-" + id, "TEST-" + id, "示例" + id, "測試部", group, role, "Y"].join(","));
    }
  }
  return participants;
}

function buildCiAwardsRows() {
  return [
    "section_id,section_title,name,department",
    "A1,測試環節一,示例0001,測試部",
    "A2,測試環節二,示例0002,測試部",
    "A3,測試環節三,示例0003,測試部"
  ];
}

function formatCsv(rows) {
  return "\uFEFF" + rows.join("\r\n") + "\r\n";
}

function prepareCiData(targetDir = DEFAULT_DATA_DIR) {
  const dir = fs.lstatSync(targetDir);
  assert(dir.isDirectory() && !dir.isSymbolicLink(), "CI requires a real directory");
  assert.deepEqual(fs.readdirSync(targetDir).sort(), EXPECTED_ENTRIES,
    "CI requires a new checkout with only prizes.csv and pool_quotas.csv under server/data.");
  for (const name of EXPECTED_ENTRIES) {
    const entry = fs.lstatSync(path.join(targetDir, name));
    assert(entry.isFile() && !entry.isSymbolicLink(), name + " must be a regular file");
  }

  const participants = buildCiParticipantsRows();
  const awards = buildCiAwardsRows();
  const files = ["participants.csv", "awards.csv"];
  const options = { flag: "wx", encoding: "utf8" };
  fs.writeFileSync(path.join(targetDir, files[0]), formatCsv(participants), options);
  fs.writeFileSync(path.join(targetDir, files[1]), formatCsv(awards), options);
  return { dataDir: targetDir, participantCount: participants.length - 1, awardCount: awards.length - 1, files };
}

if (require.main === module) prepareCiData();

module.exports = {
  DEFAULT_DATA_DIR, EXPECTED_ENTRIES, CI_GROUPS, buildCiParticipantsRows, buildCiAwardsRows, formatCsv, prepareCiData
};
