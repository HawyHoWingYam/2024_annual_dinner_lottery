const test = require("node:test");
const assert = require("node:assert/strict");
const { performance: clock } = require("node:perf_hooks");
const sp = require("./speechPlan");

const stage = sp.sanitizeNonTieredText;
const filters = [stage, sp.sanitizeDepartment, sp.sanitizePronunciation, sp.sanitizeWinnerName];
const styles = ["expressive", "colloquial", "edge", "edge-beats"];
const names = ["Grand Hyatt", "Grand Seiko", "Grand Cinema", "Grand Plaza", "Grand Lisboa",
  "Small World", "Large Bag", "Medium Roast"];
const publicNames = new RegExp("(?<![a-z0-9])(?:" + names.join("|") + ")(?![a-z0-9])", "gi");
const invisible = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/u;
const marks = [..."\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u061c",
  ..."\u200b\u200c\u200d\u2060\ufeff\u00ad\u034f\u180e\u2800\ufe0f\x00\x07\x1f\x7f\x85\x9f", "\ud800", "\udfff"];

// Independent checks after compatibility folding. Underscores delimit metadata too.
function assertPublic(text) {
  assert.equal(typeof text, "string");
  assert.doesNotMatch(text, invisible);
  const visible = text.normalize("NFKC").replace(publicNames, " ");
  assert.doesNotMatch(visible, /(?<![a-z0-9])(?:grand|small|medium|large|first|second|third|fourth|fifth)(?:[ _-]*prize)?(?![a-z0-9])/i);
  assert.doesNotMatch(visible, /(?<![a-z0-9])(?:ft|pt|guest|tiers?|pools?|quotas?|ticket(?:[ _-]*(?:no|number|id))?|participant[ _-]*id)(?![a-z])/i);
  assert.doesNotMatch(visible, /(?:特別大|特大|特等|頭|头|[一二三四五六七八九十1-9A-E]等|大|小)[ _-]*[獎奖]|特等|票號|券號/i);
}

function isolated(text, filter = stage) {
  assertPublic(text);
  assert.equal(filter(text), text);
}

test("controls inside and around rank, role and metadata tokens", () => {
  for (const mark of marks) {
    for (const token of ["FT", "PT", "Guest", "Tier3", "Pool_2", "Quota1", "ticketNo:A01",
      "ＦＴ", "ＰＴ", "Ｔｉｅｒ", "Ｇｕｅｓｔ", "Ｐｏｏｌ", "Ｑｕｏｔａ", "Ｇｒａｎｄ", "Grand Prize", "１等獎", "特等獎"]) {
      const raw = mark + [...token].join(mark) + mark;
      for (const filter of filters) {
        assert.equal(filter(raw), filter === stage && /Ｇｒ|Grand|獎/.test(token) ? "精選禮品" : "");
      }
    }
  }
  for (const filter of filters) {
    assert.equal(filter("Grand\tHyatt"), "Grand Hyatt");
    assert.equal(filter("FT\r\nVoucher"), "Voucher");
    assert.equal(filter("恭喜中獎！，？：；（好）～"), "恭喜中獎！，？：；（好）～");
  }
  assert.equal(stage("\uE0000\uE000 Grand Prize"), "\uE0000\uE000 精選禮品");
});

test("#566 compound fields end before the public suffix", () => {
  for (const [raw, expected] of [
    ["Pool_2_Voucher", "Voucher"], ["Pool2_Voucher", "Voucher"], ["Grand_Quota_1", "精選禮品"],
    ["Tier3_Guest", ""], ["Tier_3_Guest", ""], ["Tier1_Voucher", "Voucher"], ["Quota1_Gift", "Gift"],
    ["FT_Tier2_PT_Pool3_Voucher", "Voucher"], ["ＦＴ_Ｔｉｅｒ３_Ｇｕｅｓｔ", ""],
    ["G\u202Erand Prize", "精選禮品"], ["特\u202E等獎", "精選禮品"], ["F\u200ET", ""],
    ["T\u202Dier=Grand", ""], ["\u2066ＦＴ\u2069_\u200BＰＴ_Ｔｉｅｒ", ""], ["FT\u202E_Voucher", "Voucher"]
  ]) {
    for (const filter of filters) {
      assert.equal(filter(raw), filter === stage ? expected : expected.replace("精選禮品", ""), filter.name + " " + raw);
    }
  }
  for (const text of [...names, "frontier", "poolside", "Flight Ticket", "恭喜中獎！"]) {
    for (const filter of filters) assert.equal(filter(text), text);
  }
  assert.equal(sp.sanitizeWinnerName("Small Guest"), "Small Guest");
});

function* payloads() {
  let seed = 566;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const pick = values => values[Math.floor(random() * values.length)];
  const tokens = ["Grand Prize", "Small", "Medium", "Large", "First Prize", "Second", "Third",
    "頭獎", "特等獎", "一等獎", "大奖", "小獎", "FT", "PT", "Guest", "Tier3", "Tier_3",
    "Pool_2", "Quota1", "ticketNo:A01", "ticket#123", "票號:42", "role=Guest", "tiers", "pools", "quotas"];
  function disguise(token) {
    return [...token].map(c => {
      const ch = /[!-~]/.test(c) && random() < 0.5 ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c;
      return ch + (random() < 0.45 ? pick(marks) : "");
    }).join("");
  }
  for (let i = 0; i < 512; i++) {
    const [open, close] = pick(["()", "[]", "【】", "（）"]);
    const body = Array.from({ length: 3 + i % 5 }, () => disguise(pick(tokens)) + pick("_-/|:=# ")).join("");
    yield pick(["Grand Hyatt", "Small World"]) + " " + open + body + "Voucher" + close;
  }
}

test("512 seeded adversarial inputs across public scripts, clips and voice styles", () => {
  for (const raw of payloads()) {
    assert.ok(stage(raw).startsWith(raw.match(/^(Grand Hyatt|Small World)/)[0]));
    const imported = { category: "award-cover", key: "award_cover_s", text: raw };
    isolated(sp.buildColloquialText(imported));
    for (const style of styles) {
      isolated(sp.performance(imported, {}, style.startsWith("edge") ? "edge" : "roles", style).spokenText);
    }
    for (const filter of [stage, sp.sanitizeDepartment, sp.sanitizePronunciation]) isolated(filter(raw), filter);
    const section = { sectionId: "s", title: raw, subtitle: raw,
      winners: [{ name: "Alex", department: raw, pronunciation: raw }] };
    const prize = { prizeId: "p", itemName: raw };
    isolated(sp.buildAwardCoverScript(section));
    isolated(sp.buildLotteryOpenScript(prize));
    isolated(sp.buildLotteryCongratsScript(prize));
    const plan = sp.buildExpectedClipPlan({ awardsSections: [section], prizes: [prize] });
    assert.equal(plan.length, sp.SOUNDBOARD_PRESETS.length + 6);
    for (const clip of plan) {
      isolated(clip.text);
      if (clip.category === "award-winner") {
        isolated(clip.spokenText);
        isolated(clip.pronunciation, sp.sanitizePronunciation);
      }
      isolated(sp.buildColloquialText(clip));
      for (const style of styles) {
        isolated(sp.performance(clip, {}, style.startsWith("edge") ? "edge" : "roles", style).spokenText);
      }
    }
  }
});

test("10 KiB separator floods and mixed speech finish together under one second", t => {
  const n = 10240;
  const fill = token => token.repeat(Math.ceil(n / token.length));
  const inputs = ["_".repeat(n) + "x", " ".repeat(n) + "a", "-".repeat(n) + "x",
    fill("FT_"), fill("Grand "), "(".repeat(n / 2) + "FT" + ")".repeat(n / 2),
    "ticket_no" + "_".repeat(n) + "123", fill("\u202eＦＴ_Ｔｉｅｒ_Pool_2_Voucher Tier3_Guest "),
    fill("恭喜中獎！Grand Hyatt 特等獎 FT Voucher ")];
  const start = clock.now();
  for (const input of inputs) assertPublic(stage(input));
  for (const input of inputs.slice(0, 3)) assertPublic(sp.sanitizeWinnerName(input));
  const elapsed = clock.now() - start;
  t.diagnostic(elapsed.toFixed(1) + " ms combined");
  assert.ok(elapsed < 1000, elapsed + " ms");
});

test("non-string values behave like empty text without invoking coercion hooks", () => {
  function outputs(value) {
    const winner = { winnerId: value, department: value, name: value, pronunciation: value };
    const prize = { itemName: value };
    const strings = [...filters.map(filter => filter(value)), sp.publicCaption(value), sp.normalizeVoiceId(value),
      sp.computeClipHash(value, value), sp.scriptHash(value, value), sp.buildAwardCoverKey(value),
      sp.buildAwardWinnerKey(value, 0, winner), sp.buildAwardCoverScript({ title: value, subtitle: value }),
      sp.buildAwardWinnerScript(winner), sp.getPronunciation(winner), sp.buildLotteryOpenScript(prize),
      sp.buildLotteryCongratsScript(prize), sp.buildColloquialText(value), sp.performance(value).spokenText];
    for (const clip of sp.buildExpectedClipPlan({ awardsSections: [{ sectionId: "s", winners: [winner] }],
      prizes: [{ prizeId: "p", itemName: "Gift" }] })) {
      const item = { ...clip, text: value, spokenText: value };
      strings.push(sp.buildColloquialText(item));
      for (const style of styles) strings.push(sp.performance(item, {}, style.startsWith("edge") ? "edge" : "roles", style).spokenText);
    }
    for (const text of strings) {
      assert.equal(typeof text, "string");
      assert.doesNotMatch(text, /\[object Object\]|Symbol\(/);
    }
    assert.deepEqual(sp.splitMultilingualSegments(value), []);
    return strings;
  }
  const empty = outputs("");
  for (const value of [null, undefined, 0, 42, -1, NaN, Infinity, true, false, [], ["Alex"], {},
    Object.create(null), Symbol("x"), { toString() { throw new Error("boom"); } },
    { valueOf() { throw new Error("boom"); } }]) assert.deepEqual(outputs(value), empty);
});

test("string hashes retain legacy whitespace and identity rules", () => {
  assert.equal(sp.computeClipHash("male_host", " A  B "), "c6f8442617fad5ad");
  assert.equal(sp.buildAwardWinnerKey(" s ", 1, { name: " Alex ", department: "Team" }),
    "award_winner_5558a403bd709899f0e829076d8dcbd2");
  assert.equal(sp.buildAwardWinnerKey(" s ", 1, { winnerId: " W " }),
    "award_winner_fa96a41cc184ae33b5abae3b393fe91d");
  assert.equal(sp.scriptHash(" X ", " Y "), "e2f683a9348bd20e9f770d408af27aad33a599c1412ae10f1c17bed2dadd1b36");
});
