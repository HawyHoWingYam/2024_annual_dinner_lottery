"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {parseAwardsCsv, loadAwardsFile} = require("./csvData");
const {buildAwardWinnerKey, createTtsService} = require("./ttsService");
const buildFixturePack = require("./testing/buildFixturePack");

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mc-award-identity-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

test("award import reports both conflicting rows without disclosing names, aliases or IDs", t => {
  const dir = temp(t);
  const csv = [
    "section_id,section_title,name,department,note,winner_id,pronunciation",
    "S,測試,示例人,示例組,一,,讀法甲",
    "",
    "T,測試,示例人,示例組,,,",
    "S,測試, 示例人 , 示例組 ,二,,讀法乙"
  ].join("\r\n");
  const preview = parseAwardsCsv(csv);
  assert.equal(preview.errors.length, 1);
  assert.match(preview.errors[0], /第 5 列.*第 2 列.*不同.*winner_id/);
  assert.doesNotMatch(preview.errors[0], /示例|讀法/);
  fs.writeFileSync(path.join(dir, "awards.csv"), csv);
  assert.deepEqual(loadAwardsFile(dir).errors, preview.errors);

  const minimal = parseAwardsCsv("section_id,section_title,name\nS,試,甲\nS,試,甲");
  assert.match(minimal.errors[0], /第 3 列.*第 2 列.*winner_id/);
});

test("same public department and name require two non-empty IDs in either row order", () => {
  const header = "section_id,section_title,name,department,winner_id\n";
  for (const [a,b] of [["PRIVATE-A",""],["","PRIVATE-A"],["PRIVATE-A","PRIVATE-A"]]) {
    const {errors} = parseAwardsCsv(header + "S,試,甲,組別," + a + "\nS,試,甲,組別," + b);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /第 3 列.*第 2 列.*winner_id/);
    assert.doesNotMatch(errors[0], /PRIVATE/);
  }
  // These internal tags are both removed before speech key generation.
  const masked = parseAwardsCsv(header + "S,試,甲,FT,\nS,試,甲,PT,");
  assert.match(masked.errors[0], /winner_id/);
  const reused = parseAwardsCsv(header + "S,試,甲,組一,one\nS,試,乙,組二,one");
  assert.match(reused.errors[0], /winner_id/);
});

test("distinct departments, sections and explicit winner IDs keep independent speech keys", () => {
  const data = parseAwardsCsv([
    "section_id,section_title,name,department,winner_id",
    "S,試,甲,甲組,", "S,試,甲,乙組,", "T,試,甲,甲組,",
    "S,試,甲,丙組,one", "S,試,甲,丙組,two", "T,試,乙,丙組,one"
  ].join("\n"));
  assert.deepEqual(data.errors, []);
  const keys = data.rows.map((winner, i) => buildAwardWinnerKey(winner.sectionId, i, winner));
  assert.equal(new Set(keys).size, 6);
});

function dataset(winners) {
  return {awardsSections:[{sectionId:"S", title:"試", winners}]};
}

function checkCollision(service, input, duplicate, edgeOnly) {
  const original = service.inspectCacheCoverage({...input, edgeOnly});
  assert.equal(original.allReady, true);
  const changed = dataset([...input.awardsSections[0].winners, duplicate]);
  const options = {...changed, edgeOnly};
  const bad = service.inspectCacheCoverage(options);
  assert.equal(bad.allReady, false);
  assert.equal(bad.verified, false);
  assert.equal(bad.allAwardsReady, false);
  assert.equal(bad.awardExpected, original.awardExpected + 1);
  assert.equal(bad.readyAwards, original.readyAwards - 1);
  assert.equal(bad.missingCount, 2);
  assert.equal(bad.totalExpected - bad.readyTotal, 2);
  assert.deepEqual(bad.missingKeys, [buildAwardWinnerKey("S", 0, duplicate)]);
  for (let i = 0; i < 20; i++) assert.strictEqual(service.inspectCacheCoverage(options), bad);
  assert.deepEqual(service.inspectCacheCoverage({...input, edgeOnly}), original);
}

test("a verified role or Edge pack cannot cover both rows of a new identity collision", async t => {
  const cacheDir = path.join(temp(t), "cache");
  const a = {name:"測試甲", department:"甲組"};
  const b = {name:"測試甲", department:"乙組", winnerId:"private-b"};
  const data = dataset([a,b]);
  for (const edgeOnly of [false,true]) {
    await buildFixturePack({...data, cacheDir, edgeOnly, voiceIds:["female_lively"]});
  }
  const service = createTtsService({cacheDir, offline:true, synthesizeSegment:async () => assert.fail()});
  t.after(() => service.close());
  for (const edgeOnly of [false,true]) {
    assert.equal(service.inspectCacheCoverage({...data, edgeOnly}).verified, true);
    checkCollision(service, data, {...a}, edgeOnly);
    checkCollision(service, data, {...b, pronunciation:"讀法乙"}, edgeOnly);
  }
});

test("legacy cache cannot count the same ambiguous speech key twice", async t => {
  const cacheDir = path.join(temp(t), "cache");
  const data = dataset([{name:"示範", department:"組一"}]);
  const service = createTtsService({cacheDir, synthesizeSegment:async () => Buffer.alloc(4800, 0x11)});
  t.after(() => service.close());
  const result = await service.prebakeDataset({...data, voiceIds:["female_lively"]});
  assert.equal(result.ok, true);
  checkCollision(service, data, {...data.awardsSections[0].winners[0]}, false);
});
