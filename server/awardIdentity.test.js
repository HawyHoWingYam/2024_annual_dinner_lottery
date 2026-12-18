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

const { buildAwardStageView } = require("./showController");
const { publicAward } = require("./lotteryRounds");
const { buildAwardCoverScript, buildAwardWinnerScript, sanitizeWinnerName } = require("./speechPlan");

test("CSV identities stay private and map to the same speech keys across page sizes", () => {
  const names = ["陳 Ａｌｉｃｅ", "山田かな", "陳 Ａｌｉｃｅ", "李 Ken カナ", "王"];
  const data = parseAwardsCsv([
    "section_id,section_title,name,winner_id,pronunciation,per_page",
    ...names.map((name, i) => ` S , 表彰 , ${name} , secret-${i} , alias-${i} ,2`)
  ].join("\n"));
  assert.deepEqual(data.errors, []);
  const [section] = data.sections;
  assert.equal(section.perPage, 2);
  const expected = section.winners.map((winner, i) => {
    assert.equal(winner.name, names[i]);
    assert.equal(winner.winnerId, "secret-" + i);
    assert.equal(winner.pronunciation, "alias-" + i);
    return buildAwardWinnerKey("S", i, winner);
  });
  assert.equal(new Set(expected).size, names.length);
  for (const perPage of [section.perPage, 1, 3, 10]) {
    const keys = [];
    for (let page = -1; page < Math.ceil(names.length / perPage); page++) {
      const view = buildAwardStageView([{ ...section, perPage }], {
        activeSectionId: "S", step: page < 0 ? "cover" : "winners", page
      });
      const stage = publicAward(view);
      for (const output of [view, stage]) {
        assert.doesNotMatch(JSON.stringify(output), /winner_?id|pronunciation|secret-|alias-/i);
        assert.equal(output.globalStartIndex, Math.max(0, page) * perPage);
        assert.equal(output.subtitle, "");
        assert.equal(output.videoFile, "");
        assert.equal(output.winners.length, page < 0 ? 0 : Math.min(perPage, names.length - page * perPage));
      }
      stage.winners.forEach((row, localIndex) => {
        const index = stage.globalStartIndex + localIndex;
        const original = section.winners[index];
        assert.equal(index, keys.length);
        assert.deepEqual(row, { name: sanitizeWinnerName(original.name), department: "", note: "" });
        assert.deepEqual(view.winners[localIndex], { name: original.name, department: "", note: "" });
        keys.push(buildAwardWinnerKey(stage.sectionId, index, original));
      });
    }
    assert.deepEqual(keys, expected);
  }
});

test("NFKC-equivalent names keep independent speech keys and collision errors omit row values", () => {
  const header = "section_id,section_title,name,winner_id,pronunciation\n";
  const rows = "S,表彰,田中 ＡＢＣ,private-a,讀音甲\nS,表彰,田中 ABC,private-b,讀音乙";
  const valid = parseAwardsCsv(header + rows);
  assert.deepEqual(valid.errors, []);
  const [a, b] = valid.sections[0].winners;
  assert.equal(a.name.normalize("NFKC"), b.name.normalize("NFKC"));
  assert.notEqual(buildAwardWinnerKey("S", 0, a), buildAwardWinnerKey("S", 1, b));
  const reusedId = rows.replace("private-b", "private-a");
  const duplicateName = rows.replace("ＡＢＣ", "ABC").replace("private-b", "");
  for (const invalid of [reusedId, duplicateName]) {
    const { errors } = parseAwardsCsv(header + invalid);
    assert.ok(errors.length);
    assert.match(errors.join(" "), /winner_id/);
    assert.doesNotMatch(errors.join(" "), /田中|ＡＢＣ|ABC|private-|讀音/);
  }
});

test("ADR-0001 public award and spoken scripts scrub internal labels and keep proper nouns", () => {
  const tokens = "FT PT Guest 頭獎 特等獎 Grand ticket_no: T-1";
  const proper = ["Grand Hyatt", "Small World", "Large Bag", "Medium Roast"];
  const text = tokens + " " + proper.join(" ");
  const winner = { name: "小林", department: text, note: text };
  const section = { sectionId: "S", title: text, subtitle: text, winners: [winner] };
  const stage = step => publicAward(buildAwardStageView([section], { activeSectionId: "S", step }));
  const cover = stage("cover");
  const [row] = stage("winners").winners;
  for (const output of [cover.title, cover.subtitle, row.department, row.note,
    buildAwardCoverScript(section), buildAwardWinnerScript(winner)]) {
    for (const name of proper) assert.ok(output.includes(name), output);
    assert.doesNotMatch(output.replaceAll("Grand Hyatt", ""), /\b(?:FT|PT|Guest|Grand)\b|頭獎|特等獎|ticket_no|T-1/i);
  }
});
