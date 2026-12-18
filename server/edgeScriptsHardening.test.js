"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  phrases, publicText, score, automaticPhrase, COLLOQUIAL_CHOREOGRAPHY, colloquialChoreography,
  MAX_KEY_LENGTH, MAX_SCRIPT_LENGTH, normalizeEdgeScript: normalize
} = require("./edgeScripts");

const opening = { category: "lottery-open", key: "lottery_open_P1" };
const line = "開獎喇！邊位咁好彩呢？";
const job = { ...opening, personality: "lively", emotion: "happy", spokenText: line };
const automatic = { kind: "opening", clipKey: opening.key };
const huge = "x".repeat(100000);
const invalid = [null, undefined, 1, {}, [], "", "   ", "\u200B", huge];

function rejectItem(item) {
  assert.throws(() => publicText(item), /沒有對應/);
  assert.equal(colloquialChoreography(item), null);
  assert.equal(automaticPhrase(item, line), undefined);
  assert.throws(() => score(item), Error);
}

test("reject whitespace, controls, invisible characters and compatibility traversal in cue IDs", () => {
  for (const suffix of [
    "", "\u200B", "\u200C\u200D\u2060", "\uFEFF", "\u2800", "\u3000", "\u202EP1",
    "P1\0", "P1\n", "../P1", "P1/P2", "P1\\P2", "P1..P2", " P1", "P 1", "P1 ",
    "P1／P2", "P1＼P2", "．．", "‥", "P1¨", "\u00AD", "\u034F", "\u180E", "\u206F",
    "\u00A0", "\u1680", "\u200A", "\u202F", "\u205F", "\x7F", "\x9F", huge
  ]) {
    const key = "lottery_open_" + suffix;
    rejectItem({ ...job, ...automatic, key, clipKey: key });
  }
  for (const key of [...invalid, "ｌｏｔｔｅｒｙ_open_P1", opening.key.padEnd(129, "a")]) {
    rejectItem({ ...job, ...automatic, key, clipKey: key });
  }
  for (const category of [...invalid, "ｌｏｔｔｅｒｙ－ｏｐｅｎ", "lottery-open\u200B", "lottery-open "]) {
    rejectItem({ ...job, ...automatic, category });
  }
  for (const key of ["soundboard_ｃｏｕｎｔｄｏｗｎ", "soundboard_count\u200Bdown", "soundboard_constructor"]) {
    rejectItem({ ...job, category: "soundboard", kind: "opening", key, clipKey: key,
      spokenText: publicText({ category: "soundboard", key: "soundboard_countdown" }) });
  }
});

test("allow reviewed ASCII and CJK IDs through the exact length boundary", () => {
  assert.equal(MAX_KEY_LENGTH, 128);
  for (const suffix of ["P1", "P01", "AWD-01", "S1", "A1", "only", "demo", "示範", "a".repeat(115)]) {
    const key = "lottery_open_" + suffix;
    assert.equal(publicText({ ...opening, key }), line);
    assert.equal(automaticPhrase({ ...automatic, clipKey: key }, line), "auto_open");
    assert.ok(colloquialChoreography({ ...opening, key }));
    assert.deepEqual(score({ ...job, key }), score(job));
  }
});

test("require exact speech, purpose and tuning without coercion or normalization", () => {
  const welcome = { ...job, category: "soundboard", key: "soundboard_welcome" };
  const greeting = publicText(welcome);
  for (const spokenText of [...invalid, "開獎喇！\u200B邊位咁好彩呢？", "開獎喇!邊位咁好彩呢?",
    " " + line, line + " ", "皆様、こんは\u3099んは！", "［ＪＡ］皆様、こんばんは！［／ＪＡ］",
    greeting.normalize("NFD"), greeting.replace("[JA]", "[ＪＡ]"), greeting.replaceAll("[", "［")]) {
    assert.equal(automaticPhrase(automatic, spokenText), undefined);
    assert.throws(() => score({ ...job, spokenText }), /公開句/);
    assert.throws(() => score({ ...welcome, spokenText }), /公開句/);
  }
  for (const kind of [...invalid, "opening\u200B", "ｏｐｅｎｉｎｇ"]) {
    assert.equal(automaticPhrase({ ...automatic, kind }, line), undefined);
  }
  assert.equal(automaticPhrase({ ...automatic, silent: true }, line), undefined);
  for (const field of ["personality", "emotion"]) {
    for (const value of [...invalid, [job[field]], "constructor", "__proto__", "toString", job[field] + "\u200B"]) {
      assert.throws(() => score({ ...job, [field]: value }), /性格|情緒/);
    }
  }
});

test("reject arrays, inherited fields and nonenumerable pollution keys", () => {
  const row = { ...job, ...automatic };
  for (const value of [null, undefined, false, "row", Object.assign([], row), Object.create(row)]) {
    rejectItem(value);
  }
  for (const name of ["__proto__", "constructor", "prototype"]) {
    rejectItem(Object.defineProperty({ ...row }, name, { value: null }));
  }
});

test("award winners remain silent and renderer metadata never contributes speech", () => {
  assert.equal(publicText({ category: "award-winner" }), null);
  const metadata = { takeId: "take1", scriptHash: "hash", voiceId: "voice", pronunciation: "custom",
    instruction: "read", motionPreset: "greet_wave" };
  for (const value of [...invalid, "PRIVATE"]) {
    const row = { ...job, ...metadata, name: value, prize: value, award: value, itemName: value, text: value };
    assert.equal(publicText(row), line);
    assert.deepEqual(score(row), score(job));
    const winner = { ...row, ...automatic, category: "award-winner", key: value };
    assert.equal(publicText(winner), null);
    assert.equal(colloquialChoreography(winner), null);
    assert.equal(automaticPhrase(winner, line), undefined);
    assert.throws(() => score(winner), /公開句/);
  }
});

test("all eleven reviewed lines stay canonical and their exported tables are deeply frozen", () => {
  function frozen(value) {
    if (!value || typeof value !== "object") return;
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(frozen);
  }
  frozen(phrases);
  frozen(COLLOQUIAL_CHOREOGRAPHY);
  assert.throws(() => { phrases.countdown[0][0] = "changed"; }, TypeError);
  assert.throws(() => COLLOQUIAL_CHOREOGRAPHY.countdown.props.push("changed"), TypeError);
  const items = [opening, { category: "lottery-redraw", key: "lottery_redraw_P1" },
    { category: "lottery-congrats", key: "lottery_congrats_single_P1" },
    { category: "lottery-congrats", key: "lottery_congrats_multi_P1" },
    { category: "award-cover", key: "award_cover_A1" },
    ...["welcome", "countdown", "congrats", "claim_remind", "void_redraw", "bonus_hype"]
      .map(code => ({ category: "soundboard", key: "soundboard_" + code }))];
  for (const item of items) {
    const spokenText = publicText(item);
    assert.equal(normalize(spokenText), spokenText);
    assert.ok(score({ ...job, ...item, spokenText }).length);
  }
});

test("normalize multilingual runs, spaces and markup to a stable canonical form", () => {
  const punctuation = "！，？：；（）～、。「」『』【】";
  for (const [raw, expected] of [
    ...invalid.slice(0, -1).map(value => [value, ""]),
    [punctuation, punctuation], ["ｺﾝﾊﾞﾝﾊ", "コンバンハ"], ["は\u3099は\u309A", "ばぱ"],
    ["ＭａｃＢｏｏｋ　Ｐｒｏ　１４", "MacBook Pro 14"], ["ﬁne", "fine"],
    ["［ｊａ］ｺﾝﾊﾞﾝﾊ［／ｊａ］", "[JA]コンバンハ[/JA]"], ["[en]  Hello  [/en]", "[EN]Hello[/EN]"],
    ["[yue] 恭喜 ！ [/yue]", "[YUE]恭喜！[/YUE]"], ["[JA]   [/JA]", ""],
    ["a [JA]\u200B[/JA] b", "a b"], ["[JA]hello", "hello"], ["hello[/JA]", "hello"],
    ["[JA][EN]hi[/EN][/JA]", "hi"], ["[JA]hey[/EN]", "hey"], ["は[/JA]\u3099", "ば"],
    ["A\r\n\t\u00A0\u1680\u2001\u202F\u205F\u3000B  。", "A B。"],
    ["A\0\x0B\x0C\x1F\x7F\x9F\u00AD\u034F\u180E\u200D\u202E\u2060\u2800\uFEFFB", "AB"],
    [" [en] hi [/En]  [ja] は\u3099 [/JA] ", "[EN]hi[/EN] [JA]ば[/JA]"]
  ]) {
    assert.equal(normalize(raw), expected);
    assert.equal(normalize(expected), expected);
  }
});

test("retain speech after long invisible padding", () => {
  assert.equal(normalize("\u200B".repeat(3000) + "恭喜晒！"), "恭喜晒！");
});

test("reserve the closing tag when a long emoji span exceeds the output budget", () => {
  const raw = "A[JA]" + "🍙".repeat(1200) + "[/JA]";
  assert.equal(normalize(raw, { maxLength: 20 }), "A[JA]" + "🍙".repeat(10) + "[/JA]");
});

test("limit code points and reserve closing tags even at tiny budgets", () => {
  assert.equal(MAX_SCRIPT_LENGTH, 512);
  for (const maxLength of [0, -1, 1.5, Infinity, NaN, "20", null, 9999]) {
    assert.equal(normalize(huge, { maxLength }), "x".repeat(512));
  }
  for (const char of ["粵", "x", "あ", "🍙", "𠀀"]) {
    for (const maxLength of [1, 20, 64, 512]) {
      assert.equal(normalize(char.repeat(100000), { maxLength }), char.repeat(maxLength));
    }
  }
  for (const lang of ["JA", "EN", "YUE"]) {
    const raw = "A[" + lang + "]" + "🍙".repeat(1000) + "[/" + lang + "]";
    for (const maxLength of [1, 9, 10, 11, 12, 13, 20, 64, 512]) {
      const size = maxLength - 1 - 2 * lang.length - 5;
      const expected = size < 1 ? "A" : "A[" + lang + "]" + "🍙".repeat(size) + "[/" + lang + "]";
      const result = normalize(raw, { maxLength });
      assert.equal(result, expected);
      assert.equal(normalize(result), result);
    }
  }
});
