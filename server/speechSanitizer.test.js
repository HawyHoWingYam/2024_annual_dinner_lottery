"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  sanitizeNonTieredText: stage, sanitizeDepartment, sanitizeWinnerName, sanitizePronunciation,
  RANKING_WORD_PATTERN, buildAwardWinnerScript, getPronunciation, buildExpectedClipPlan,
  buildLotteryOpenScript, buildLotteryCongratsScript, buildColloquialText, performance,
  sanitizePrizeItemName, scriptHash, planSignature
} = require("./speechPlan");
const { publicPrize, publicAward, attachLotteryRounds } = require("./lotteryRounds");
const { drawRequestHash } = require("./lotteryState");
const { formatNextDrawViewModel } = require("../product/src/lottery/stageStateMachine.cjs");
const { phrases, publicText, automaticPhrase, colloquialChoreography, score } = require("./edgeScripts");

test("plural fields and numeric identifiers preserve adjacent words", () => {
  for (const [input, expected] of [
    ["Team_pools_quotas_tiers", "Team"],
    ["Office_pools_tiers", "Office"],
    ["Pool_2_Voucher", "Voucher"],
    ["quota_10_Gift", "Gift"],
    ["ticket_123_Bonus", "Bonus"],
    ["poolside", "poolside"],
    ["carpools", "carpools"]
  ]) {
    for (const clean of [stage, sanitizeDepartment, sanitizePronunciation, sanitizeWinnerName]) {
      assert.equal(clean(input), expected, clean.name + ": " + input);
    }
  }
});

test("role and field boundaries remove separators without joining words", () => {
  for (const [input, expected] of [
    ["FT_staff", "staff"], ["FT_Voucher", "Voucher"], ["PT_Only", "Only"],
    ["Office_FT", "Office"], ["Office_FT_Voucher", "Office Voucher"],
    ["Guest_Pass", "Pass"], ["VIP_Guest", "VIP"], ["internal_tier=Grand", "internal"],
    ["prize_pool:small", "prize"], ["user_role:FT", "user"], ["my_ticket#A01", "my"],
    ["Office_FT_pool", "Office"], ["my_quota:10", "my"], ["F_PT_T", "F T"],
    ["ＦＴ＿ｓｔａｆｆ", "staff"], ["ＰＴ＿Ｏｎｌｙ", "Only"], ["Office-PT-Voucher", "Office Voucher"]
  ]) {
    for (const clean of [stage, sanitizeDepartment, sanitizePronunciation, sanitizeWinnerName]) {
      assert.equal(clean(input), expected, input);
    }
  }
});

test("paired metadata separators consume the identifier but preserve non-code prose", () => {
  for (const clean of [stage, sanitizeDepartment, sanitizePronunciation, sanitizeWinnerName]) {
    for (const input of ["ticket_no__DEMO97", "ticketNo:#A01", "ticketNo:-DEMO97",
      "quota__10", "pool:#1", "tier==Grand", "ticket:#A01", "ticket=##A01",
      "participant_id : = P01", "role:=Guest", "quota_ - 10"]) {
      assert.equal(clean(input), "", input);
    }
    assert.equal(clean("ticket_no - 大家好"), "大家好");
  }
});

test("winner annotations strip role and rank lists while retaining public names and other labels", () => {
  for (const suffix of ["(FT / Guest)", "(PT/Grand)", "(FT, Grand)", "FT/Guest",
    "PT|Grand", "FT / Guest", "（PT，Guest）", "[FT、Small]", "【Grand | Guest】"]) {
    const name = "陳志明 " + suffix;
    assert.equal(sanitizeWinnerName(name), "陳志明", name);
    assert.equal(buildAwardWinnerScript({name}), "恭喜，陳志明！");
  }
  for (const suffix of ["(Guest / VIP)", "(VIP | Grand)", "(FT, VIP、Guest)", "(VIP)"]) {
    assert.equal(sanitizeWinnerName("陳志明 " + suffix), "陳志明 (VIP)", suffix);
  }
  for (const name of ["陳志明 (Grand Hyatt)", "FinTech R&D", "Small Guest", "[JA]たなか[/JA]"]) {
    assert.equal(sanitizeWinnerName(name), name);
  }
});

test("#330 F01 publicAward sanitizes Stage fields and preserves legitimate winner names", () => {
  const names = ["Small Guest", "John Small", "Mary Guest", "Grand Hyatt", "陳志明", "Michelle Chan"];
  const award = publicAward({
    title: "頭獎 Service",
    subtitle: "PT Recognition",
    winners: ["陳志明 (FT / Guest)", "林家豪 FT_PT 頭獎 ticketNo:123", "FT 頭獎 ticketNo:123", ...names]
      .map(name => ({ name, department: "Office_FT", note: "Thanks ticketNo:123" }))
  });
  assert.equal(award.title, "精選禮品 Service");
  assert.equal(award.subtitle, "Recognition");
  assert.deepEqual(award.winners, ["陳志明", "林家豪", "", ...names]
    .map(name => ({ name, department: "Office", note: "Thanks" })));
});

test("#330 F01 POST /draw replay sanitizes Stage winners without changing saved records", () => {
  const names = ["Small Guest", "Grand Hyatt", "陳志明"];
  const body = { requestId: "request-001", prizeId: "P1", roundId: "round-001", expectedVersion: 0 };
  const records = ["陳志明 (PT / Grand)", "黃詩韻 FT_頭獎 ticket_no_DEMO97", "FT 頭獎 ticketNo:123", ...names]
    .map((name, i) => ({
      recordId: "R" + i, name, department: "Office_PT", subItem: "FT_Voucher",
      prizeId: body.prizeId, label: "頭獎 Lucky", itemName: "PT_Gift"
    }));
  const original = structuredClone(records);
  const round = {
    requestId: body.requestId, requestHash: drawRequestHash(body), roundId: body.roundId,
    version: 1, status: "saved", isRedraw: true, recordIds: records.map(record => record.recordId)
  };
  const store = { state: { records, rounds: [round] }, verifyDisk() {} };
  let draw;
  attachLotteryRounds({
    get() {},
    post(path, handler) {
      if (path === "/draw") draw = handler;
    }
  }, { store, buildStageState: () => ({}) });

  const result = draw({ body }, { json: payload => payload });
  assert.equal(result.replayed, true);
  assert.deepEqual(result.prize, publicPrize(original[0], round.isRedraw));
  assert.deepEqual(result.winners, ["陳志明", "黃詩韻", "", ...names].map((name, i) => ({
    recordId: original[i].recordId, name, department: "Office", subItem: "Voucher"
  })));
  assert.deepEqual(store.state.records, original);
});

test("internal values and identifiers disappear across all speech fields", () => {
  for (const input of [
    "ticket_no_DEMO97", "ticket_id-A01", "ticketNumber:DEMO-97", "participant_id_P01",
    "winner_quota_5", "allowed_tiers_FT", "pool_id_small", "quota_10", "pool_1", "ticket_123",
    "ticket_#123", "ticket_FT_#123", "ticket_PT_no:DEMO-97", "FT_pool_1", "tier=一等獎",
    "Ｇｕｅｓｔ", "ｔｉｅｒ＝Ｇｒａｎｄ", "ｐｏｏｌ：ｓｍａｌｌ", "ｔｉｃｋｅｔＮｏ：ＤＥＭＯ－９７", "ᵗⁱᵉʳ",
    "F\u200BT", "t\u200Bier=Grand", "P\u00adT", "F\u034f\u200c\u200d\u2060\ufeffT",
    "抽獎券編號：DEMO-97", "抽奖券号码_123", "票号#A01", "券號＃A01", "票券#A01", "group:FT"
  ]) {
    for (const clean of [stage, sanitizeDepartment, sanitizePronunciation, sanitizeWinnerName]) {
      assert.equal(clean(input), "", input);
    }
  }
});

test("rank normalization covers compatibility characters and reassembled ranks", () => {
  for (const input of [
    "Grand_Prize", "Grand-Prize", "GrandPrize", "First_Prize", "頭_獎", "特_等_獎", "一_等_獎",
    "特 等", "特_等", "特别大奖", "大_獎", "小_獎", "IV等獎", "Ⅴ等獎", "特FT等獎",
    "Ｇｒａｎｄ　Ｐｒｉｚｅ", "Ｇｒａｎｄ＿Ｐｒｉｚｅ", "１等獎", "Ａ等獎", "ａ等獎", "①等獎",
    "𝐆𝐫𝐚𝐧𝐝 𝐏𝐫𝐢𝐳𝐞", "ﬁrst prize", "G\u200Brand Prize", "特\u200B等獎"
  ]) {
    assert.equal(stage(input), "精選禮品", input);
    for (const clean of [sanitizeDepartment, sanitizeWinnerName, sanitizePronunciation]) {
      assert.equal(clean(input), "", input);
    }
  }
  assert.equal(stage("Award_Grand"), "Award 精選禮品");
  for (const input of ["Grand FT Hyatt", "Grand_FT_Hyatt", "Grand-FT-Hyatt"]) {
    assert.equal(stage(input), "精選禮品 Hyatt");
    assert.equal(sanitizePronunciation(input), "Hyatt");
  }
  assert.equal(stage("\uE0000\uE000 Grand Prize"), "\uE0000\uE000 精選禮品");
});

test("public phrases, ordinary words and punctuation survive normalization", () => {
  for (const input of [
    "Grand Hyatt、Small World、Grand Seiko、Grand Cinema、Grand Plaza、Grand Lisboa，中獎",
    "Large Bag", "Medium Roast", "Grand Hyatt - 雙人住宿", "恭喜中獎！", "中奖？好；～",
    "價值：HK$1,000（雙人）！", "Flight Ticket", "FinTech R&D", "MacBook Pro - 14 吋",
    "after left gift dept poolside frontier guestbook grandson smallest Largest Firstly"
  ]) {
    assert.doesNotMatch(input, RANKING_WORD_PATTERN);
    assert.equal(stage(input), input);
    assert.equal(sanitizePronunciation(input), input);
  }
  assert.equal(stage("Ｇｒａｎｄ　Ｈｙａｔｔ"), "Grand Hyatt");
  assert.equal(stage("Ｓｍａｌｌ　Ｗｏｒｌｄ"), "Small World");
});

test("personal names retain surnames while overrides reject standalone ranks and roles", () => {
  for (const name of ["Small Guest", "陳志明", "陳大文", "張小美", "Michelle Chan", "John Small", "Mary Guest", "Grand Hyatt"]) {
    assert.equal(buildAwardWinnerScript({name, department: "PT"}), "恭喜，" + name + "！");
  }
  for (const name of ["Grand", "Small", "Guest", "First", "Medium", "Large", "FT", "tier=Grand"]) {
    assert.equal(buildAwardWinnerScript({name}), "恭喜，得獎同事！");
  }
  for (const label of ["(Guest)", "（Guest）", "[Guest]", "(Grand)", "(Small)", "(Medium)", "(Large)",
    "Grand Award", "Medium Draw", "Small_Tier", "Large_Pool", "First Prize", "Grand_Winners",
    "[EN]FT[/EN]", "[YUE]頭獎[/YUE]", "[JA]Grand[/JA]"]) {
    assert.equal(sanitizeWinnerName("陳大文 " + label), "陳大文", label);
  }
  for (const pronunciation of ["夏田", "測試一", "測試二", "試驗", "讀法乙", "[JA]たなか[/JA]", "Michelle Chan", "Grand Hyatt"]) {
    assert.equal(getPronunciation({name:"陳大文", pronunciation}), pronunciation);
  }
  assert.equal(getPronunciation({name:"陳大文 (PT)", pronunciation:"陳大文 Grand Guest"}), "");
  assert.equal(sanitizeDepartment("／ FT_營運部（Ｇｕｅｓｔ） | Grand Prize、"), "營運部");
});

test("planned captions and spoken aliases use separate screened values", () => {
  const winner = {name:"陳大文 (Guest) 頭_獎", department:"FT_營運部", pronunciation:"夏田 GrandPrize ticketNo:A01"};
  const plan = buildExpectedClipPlan({awardsSections:[{sectionId:"A", winners:[winner]}]});
  const row = plan.find(item => item.category === "award-winner");
  assert.equal(row.text, "營運部，陳大文！");
  assert.equal(row.pronunciation, "夏田");
  assert.equal(row.spokenText, "營運部，夏田！");
  assert.equal(performance(row).spokenText, row.spokenText);
  assert.equal(performance({...row, spokenText:"PT，Grand！"}).spokenText, "恭喜，得獎同事！");
  assert.equal(performance({...row, spokenText:"恭喜，Small Guest！"}).spokenText, "恭喜，Small Guest！");
  assert.equal(sanitizeWinnerName("陳大文 Grand_pool_1"), "陳大文");
  assert.equal(stage("tier=一等獎恭喜中獎！"), "恭喜中獎！");
});

test("#253 S10 prize names fall back after sanitization and preserve public names", () => {
  for (const raw of ["FT_PT", "FT", "tier=Grand", "ticketNo:A01", "Guest", "", "   "]) {
    assert.equal(sanitizePrizeItemName(raw), "幸運禮品", raw);
  }
  for (const raw of ["Grand Prize", "頭獎"]) assert.equal(sanitizePrizeItemName(raw), "精選禮品");
  for (const raw of ["Grand Hyatt", "MacBook Pro 14 吋"]) assert.equal(sanitizePrizeItemName(raw), raw);
});

test("#253 S10 a drawable public prize keeps the Stage board visible", () => {
  const prize = publicPrize({ prizeId: "P1", itemName: "FT_PT", label: "FT" });
  assert.deepEqual(prize, { prizeId: "P1", displayLabel: "", itemName: "幸運禮品", isRedraw: false });
  const board = formatNextDrawViewModel({ nextPrize: { ...prize, nextDrawCount: 1 } });
  assert.equal(board.visible, true);
  assert.equal(board.itemName, "幸運禮品");
  assert.equal(board.drawDisabled, false);
});

test("#253 S10 planned lottery clips agree with runtime scripts across voice styles", () => {
  const raw = { prizeId: "P1", itemName: "FT_PT" };
  const pub = publicPrize(raw);
  const plan = buildExpectedClipPlan({ prizes: [raw] });
  const publicPlan = buildExpectedClipPlan({ prizes: [pub] });
  assert.deepEqual(plan, publicPlan);
  assert.equal(planSignature(plan), planSignature(publicPlan));
  assert.deepEqual(buildExpectedClipPlan({ prizes: [{ ...raw, itemName: "   " }] }), buildExpectedClipPlan());
  for (const [key, text] of [
    ["lottery_open_P1", buildLotteryOpenScript(pub)],
    ["lottery_redraw_P1", buildLotteryOpenScript({ ...pub, isRedraw: true })],
    ["lottery_congrats_single_P1", buildLotteryCongratsScript(pub, 1)],
    ["lottery_congrats_multi_P1", buildLotteryCongratsScript(pub, 5)]
  ]) {
    const clip = plan.find(item => item.key === key);
    assert.ok(clip, key);
    assert.equal(clip.text, text);
    assert.equal(scriptHash(clip.text), scriptHash(text));
    for (const style of ["expressive", "colloquial", "edge", "edge-beats"]) {
      const mode = style.startsWith("edge") ? "edge" : "roles";
      assert.deepEqual(performance(clip, {}, mode, style), performance({ ...clip, text }, {}, mode, style));
    }
  }
});

test("#253 S10 blank lottery templates perform like the fallback prize", () => {
  for (const [category, text] of [
    ["lottery-open", "屋頂打開喇！一齊睇下邊位好運同事帶走 ！"],
    ["lottery-redraw", "補抽開始喇！睇下今次  花落誰家！"],
    ["lottery-congrats", "結果出爐喇！恭喜晒抽中  嘅好運同事！"],
    ["lottery-congrats", "恭喜晒以上各位抽中  嘅好運同事！"]
  ]) {
    const item = { category, text };
    const fallback = { category, text: text.replace(" ", " 幸運禮品") };
    assert.match(buildColloquialText(item), /幸運禮品/);
    for (const style of ["expressive", "colloquial"]) {
      const result = performance(item, {}, "roles", style);
      assert.equal(result.spokenText, performance(fallback, {}, "roles", style).spokenText);
      if (style === "colloquial" || category === "lottery-congrats") {
        assert.match(result.spokenText, /幸運禮品/);
      }
    }
  }
});

test("lottery fallback and re-screening apply to extracted fields and unrecognized scripts", () => {
  for (const itemName of ["FT", "tier=Grand", "FT_PT"]) {
    for (const isRedraw of [true, false]) {
      const text = buildLotteryOpenScript({itemName, isRedraw});
      assert.match(text, /幸運禮品/);
      assert.match(buildColloquialText({category:isRedraw ? "lottery-redraw" : "lottery-open",
        text:text.replace("幸運禮品", itemName)}), /幸運禮品/);
    }
    for (const count of [1, 2]) {
      const text = buildLotteryCongratsScript({itemName}, count);
      assert.match(text, /幸運禮品/);
      const item = {category:"lottery-congrats", text:text.replace("幸運禮品", itemName)};
      assert.match(buildColloquialText(item), /幸運禮品/);
      assert.match(performance(item).spokenText, /幸運禮品/);
    }
  }
  const cover = {category:"award-cover", text:"接下來係頒獎環節，FT_團隊！Grand_Prize，請大家掌聲鼓勵！"};
  assert.match(buildColloquialText(cover), /團隊！精選禮品/);
  assert.doesNotMatch(performance(cover).spokenText, /FT|Grand/);
  assert.equal(buildColloquialText({category:"lottery-congrats", text:"PT_禮物"}), "禮物");
});

test("closed Edge vocabulary is immutable and contains only public text", () => {
  assert.ok(Object.isFrozen(phrases));
  for (const parts of Object.values(phrases)) {
    assert.ok(Object.isFrozen(parts));
    for (const tuple of parts) assert.ok(Object.isFrozen(tuple));
    const sentence = parts.map(([text]) => text).join("");
    assert.equal(stage(sentence), sentence);
  }
  assert.throws(() => { phrases.countdown[0][0] = "FT"; }, TypeError);
  for (const item of buildExpectedClipPlan({prizes:[{prizeId:"P",itemName:"FT"}], awardsSections:[{sectionId:"A"}]})) {
    assert.equal(stage(publicText(item)), publicText(item));
    assert.ok(colloquialChoreography(item));
  }
});

test("Edge requires matching categories, prefixes and nonempty suffixes", () => {
  for (const [category, prefix, kind] of [
    ["soundboard", "soundboard_", ""], ["lottery-open", "lottery_open_", "opening"],
    ["lottery-redraw", "lottery_redraw_", "opening"], ["award-cover", "award_cover_", "cover"],
    ["lottery-congrats", "lottery_congrats_single_", "congrats"],
    ["lottery-congrats", "lottery_congrats_multi_", "congrats"]
  ]) {
    const spoken = publicText({category, key:prefix + "countdown"});
    for (const key of [null, 42, prefix, prefix + " ", "xxxxxxxxxxxcountdown", "lottery_congrats_unknown_A"]) {
      assert.throws(() => publicText({category, key}), /沒有對應/);
      assert.equal(colloquialChoreography({category, key}), null);
      assert.equal(automaticPhrase({kind, clipKey:key}, spoken), undefined);
    }
  }
  for (const item of [null, {}, {category:"soundboard", key:"soundboard_constructor"},
    {category:"soundboard", key:"soundboard_lottery-open"}, {category:"countdown", key:"countdown"}]) {
    assert.throws(() => publicText(item), /沒有對應/);
    assert.equal(colloquialChoreography(item), null);
  }
  assert.equal(publicText({category:"award-winner"}), null);
  assert.equal(automaticPhrase(null, "abc"), undefined);
  assert.equal(automaticPhrase({kind:"opening", clipKey:"lottery_open_A"}, 1), undefined);
});

test("score validates both tuning keys against own properties", () => {
  const row = {category:"soundboard", key:"soundboard_countdown", personality:"lively", emotion:"neutral"};
  row.spokenText = publicText(row);
  assert.equal(score(row).length, 3);
  assert.throws(() => score(null), /性格|情緒/);
  for (const field of ["personality", "emotion"]) {
    for (const key of ["constructor", "toString", "__proto__", "unknown"]) {
      assert.throws(() => score({...row, [field]:key}), /性格|情緒/);
    }
  }
});
