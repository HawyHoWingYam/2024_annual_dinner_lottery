"use strict";

// Only a sparse, disposable checkout is a valid destination. Never read,
// replace or clean a locally supplied participant list, award or recording.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dir = path.resolve(__dirname, "../data");
assert.deepEqual(fs.readdirSync(dir).sort(), ["pool_quotas.csv", "prizes.csv"],
  "CI requires a new checkout with only prizes.csv and pool_quotas.csv under server/data.");

const participants = ["ticket_no,participant_id,name,department,group,role,eligible"];
const groups = [
  ["FACTORY", "FT", 105], ["FACTORY", "PT", 6], ["SHOP", "FT", 232], ["SHOP", "PT", 186],
  ["OFFICE", "FT", 76], ["OFFICE", "PT", 4], ["GUEST", "Guest", 91]
];
for (const [group, role, count] of groups) {
  for (let i = 0; i < count; ++i) {
    const id = String(participants.length).padStart(4, "0");
    participants.push(["TKT-" + id, "TEST-" + id, "示例" + id, "測試部", group, role, "Y"].join(","));
  }
}

const awards = [
  "section_id,section_title,name,department",
  "A1,測試環節一,示例0001,測試部",
  "A2,測試環節二,示例0002,測試部",
  "A3,測試環節三,示例0003,測試部"
];

for (const [name, rows] of Object.entries({ participants, awards })) {
  fs.writeFileSync(path.join(dir, name + ".csv"), "\uFEFF" + rows.join("\r\n") + "\r\n", { flag: "wx" });
}
