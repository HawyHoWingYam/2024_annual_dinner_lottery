const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  VOICE_PROFILES,
  normalizeVoiceId,
  sanitizeNonTieredText,
  splitMultilingualSegments,
  estimateAudioDurationMs,
  buildAwardWinnerScript,
  buildLotteryOpenScript,
  buildExpectedClipPlan,
  createTtsService
} = require("./ttsService");

test("splitMultilingualSegments keeps Cantonese+English together and splits Japanese Kana or [JA] tags", () => {
  const yueEn = splitMultilingualSegments("恭喜 FinTech R&D 部門嘅 Michelle Chan！");
  assert.deepEqual(yueEn, [{ lang: "yue", text: "恭喜 FinTech R&D 部門嘅 Michelle Chan！" }]);

  const tagged = splitMultilingualSegments("各位晚上好！[JA]皆様、こんばんは！[/JA]祝大家滿載而歸！");
  assert.deepEqual(tagged, [
    { lang: "yue", text: "各位晚上好！" },
    { lang: "ja", text: "皆様、こんばんは！" },
    { lang: "yue", text: "祝大家滿載而歸！" }
  ]);

  const autoKana = splitMultilingualSegments("多謝大家支持。本日はありがとうございます！一齊開獎啦！");
  assert.equal(autoKana.length, 3);
  assert.equal(autoKana[0].lang, "yue");
  assert.equal(autoKana[1].lang, "ja");
  assert.equal(autoKana[2].lang, "yue");
});

test("ADR-0001 non-tiered speech sanitizer strips forbidden prize rank words", () => {
  const {
    VOICE_PROFILES: profiles, PERSONALITIES, EMOTIONS, SOUNDBOARD_PRESETS,
    COLLOQUIAL_SOUNDBOARD, RANKING_WORD_PATTERN, performance
  } = require("./speechPlan");
  const { phrases, publicText } = require("./edgeScripts");

  assert.equal(Object.keys(profiles).length, 3);
  assert.equal(PERSONALITIES.length, 5);
  assert.equal(EMOTIONS.length, 7);

  const clean = sanitizeNonTieredText("抽中今年嘅特等獎、頭獎、大獎、小獎、大奖、小奖、特大獎、A等獎同 Grand / Small MacBook Pro");
  assert.ok(!clean.includes("特等獎"));
  assert.ok(!clean.includes("頭獎"));
  assert.ok(!clean.includes("大獎"));
  assert.ok(!clean.includes("小獎"));
  assert.ok(!clean.includes("大奖"));
  assert.ok(!clean.includes("小奖"));
  assert.ok(!clean.includes("A等獎"));
  assert.ok(!/\b(?:Grand|Small)\b/i.test(clean));
  assert.equal(sanitizeNonTieredText("恭喜中獎！"), "恭喜中獎！");

  const openLine = buildLotteryOpenScript({ itemName: "MacBook Pro 14 吋", isRedraw: false });
  assert.ok(openLine.includes("MacBook Pro 14 吋"));
  assert.ok(!RANKING_WORD_PATTERN.test(openLine));

  // Enforce ADR-0001 rankingWordPattern across ALL soundboard presets, edgeScripts, and colloquial templates
  for (const preset of SOUNDBOARD_PRESETS) {
    assert.equal(RANKING_WORD_PATTERN.test(preset.text), false, `preset ${preset.id} leaked tier word`);
  }
  for (const [id, text] of Object.entries(COLLOQUIAL_SOUNDBOARD)) {
    assert.equal(RANKING_WORD_PATTERN.test(text), false, `colloquial ${id} leaked tier word`);
  }
  for (const [id, parts] of Object.entries(phrases)) {
    const joined = parts.map(p => p[0]).join("");
    assert.equal(RANKING_WORD_PATTERN.test(joined), false, `edge phrase ${id} leaked tier word`);
  }

  const samplePlan = buildExpectedClipPlan({
    awardsSections: [{
      sectionId: "S1", title: "長期服務獎", subtitle: "十年同行",
      winners: [{ winnerId: "W1", name: "陳志明", department: "營運部" }]
    }],
    prizes: [{ prizeId: "P1", itemName: "旅遊禮券" }]
  });
  for (const item of samplePlan) {
    if (item.category !== "award-winner") {
      const edgeLine = publicText(item);
      assert.equal(RANKING_WORD_PATTERN.test(edgeLine), false, `edge publicText ${item.key} leaked tier word`);
    }
    for (const style of ["original", "expressive", "edge-beats", "colloquial"]) {
      const perf = performance(item, { voiceId: "female_lively", personality: "lively", emotion: "neutral" }, "roles", style);
      assert.equal(RANKING_WORD_PATTERN.test(perf.spokenText), false, `${style} ${item.key} leaked tier word: ${perf.spokenText}`);
    }
  }

  // Verify colloquial templates use authentic HK Cantonese phrasing and prize-aware lines
  const openCol = performance(samplePlan.find(c => c.category === "lottery-open"), {}, "roles", "colloquial");
  assert.match(openCol.spokenText, /跟住落嚟/);
  assert.match(openCol.spokenText, /旅遊禮券/);
  assert.ok(openCol.choreography && openCol.choreography.motionPreset === "roof_open_hype");
  const welcomeCol = performance(samplePlan.find(c => c.key === "soundboard_welcome"), {}, "roles", "colloquial");
  assert.match(welcomeCol.spokenText, /大家好/);
  assert.match(welcomeCol.spokenText, /晚安/);
  assert.match(welcomeCol.spokenText, /拎晒好禮返屋企/);
  assert.match(welcomeCol.spokenText, /\[JA\]皆様、こんばんは！\[\/JA\]/);
});

test("createTtsService synthesizes multilingual segments with matching gender voices, caches, and respects overrides", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-test-"));
  const calls = [];
  const fakeSynthesize = async ({ text, voice, lang }) => {
    calls.push({ text, voice, lang });
    return Buffer.alloc(6000, 0x55); // 6000 bytes = 1000ms at 48kbps
  };

  try {
    const tts = createTtsService({ cacheDir: tmpDir, synthesizeSegment: fakeSynthesize });
    const res = await tts.synthesizeToCache({
      voiceId: "male_host",
      clipKey: "soundboard_welcome",
      text: "大家好！[JA]こんばんは！[/JA]"
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].voice, VOICE_PROFILES.male_host.cantoneseVoice);
    assert.equal(calls[1].voice, VOICE_PROFILES.male_host.japaneseVoice);
    assert.equal(res.durationMs, 2000);
    assert.equal(res.source, "synthesized");

    // Second lookup hits local cache without calling synthesizer
    const hit = await tts.synthesizeToCache({
      voiceId: "male_host",
      clipKey: "soundboard_welcome",
      text: "大家好！[JA]こんばんは！[/JA]"
    });
    assert.equal(calls.length, 2);
    assert.equal(hit.source, "cache");

    // Override file takes precedence over cache
    const overrideDir = path.join(tmpDir, "overrides", "male_host");
    fs.mkdirSync(overrideDir, { recursive: true });
    fs.writeFileSync(path.join(overrideDir, "soundboard_welcome.mp3"), Buffer.alloc(12000, 0xaa));

    const over = tts.resolveCachedClip({
      voiceId: "male_host",
      clipKey: "soundboard_welcome",
      text: "大家好！[JA]こんばんは！[/JA]"
    });
    assert.equal(over.source, "override");
    assert.equal(over.durationMs, 2000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildExpectedClipPlan and inspectCacheCoverage track award winner readiness per voice", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-plan-"));
  try {
    const sections = [
      {
        sectionId: "AWD-01",
        title: "長期服務獎",
        subtitle: "十年同行",
        winners: [{ name: "陳志明", department: "廠房生產部" }]
      }
    ];
    const prizes = [{ prizeId: "P01", itemName: "iPhone 16 Pro Max 512GB" }];
    const tts = createTtsService({
      cacheDir: tmpDir,
      synthesizeSegment: async () => Buffer.alloc(4800, 0x11)
    });

    const before = tts.inspectCacheCoverage({
      voiceId: normalizeVoiceId("female_lively"),
      awardsSections: sections,
      prizes
    });
    assert.equal(before.allAwardsReady, false);
    assert.equal(before.awardExpected, 2);

    const summary = await tts.prebakeDataset({
      voiceIds: ["female_lively", "male_host"],
      awardsSections: sections,
      prizes
    });
    assert.equal(summary.ok, true);

    const afterFemale = tts.inspectCacheCoverage({
      voiceId: "female_lively",
      awardsSections: sections,
      prizes
    });
    const afterMale = tts.inspectCacheCoverage({
      voiceId: "male_host",
      awardsSections: sections,
      prizes
    });
    assert.equal(afterFemale.allReady, true);
    assert.equal(afterMale.allReady, true);
    assert.equal(buildAwardWinnerScript(sections[0].winners[0]), "廠房生產部，陳志明！");
    assert.ok(estimateAudioDurationMs(Buffer.alloc(9000)) === 1500);
    assert.ok(buildExpectedClipPlan({ awardsSections: sections, prizes }).length > 6);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("offline playback accepts a present cue but never synthesizes a missing or forced cue", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-offline-speech-"));
  t.after(() => fs.rmSync(dir, {recursive:true}));
  let calls = 0;
  const synthesizeSegment = async () => {calls++; return Buffer.alloc(6000,0x55);};
  const options = {cacheDir:dir, synthesizeSegment};
  const {id, text} = require("./ttsService").SOUNDBOARD_PRESETS.find(p => p.id === "countdown");
  const cue = {voiceId:"male_host", text, clipKey:"soundboard_"+id};
  const tts = createTtsService({...options, offline:true});
  await assert.rejects(tts.synthesizeToCache(cue), /離線播放/);
  await assert.rejects(tts.synthesizeToCache({...cue, force:true}), /離線播放/);
  assert.equal(calls,0);
  const stored = await createTtsService(options).synthesizeToCache(cue);
  assert.equal(calls,1);
  const hit = await tts.synthesizeToCache(cue);
  assert.equal(hit.filePath,stored.filePath);
  assert.deepEqual(hit.buffer,stored.buffer);
  await assert.rejects(tts.synthesizeToCache({...cue, force:true}), /離線播放/);
  assert.equal(calls,1);
});

test("ADR-0001 strips English ranks before arbitrary labels while preserving allowlisted names", () => {
  const { RANKING_WORD_PATTERN } = require("./speechPlan");
  for (const raw of ["Grand Award", "Medium Draw", "Small Winners", "Grand FT", "Large Event",
    "First Prize", "Second PT", "Third Guest", "Fourth Draw", "Fifth Award", "一等獎", "二等", "特等獎"]) {
    const clean = sanitizeNonTieredText(raw);
    assert.match(clean, /精選禮品/);
    assert.doesNotMatch(clean, /Grand|Medium|Small|Large|First|Second|Third|Fourth|Fifth|FT|PT|Guest/i);
    assert.doesNotMatch(clean, RANKING_WORD_PATTERN);
  }
  for (const raw of ["Grand_Award", "Grand_Prize", "Small_Winners", "Medium_Draw", "First_Prize",
    "Grand FT Hyatt", "Grand Pool Hyatt", "Small Guest World", "Grand tier Hyatt"]) {
    assert.match(raw, RANKING_WORD_PATTERN);
    const cleaned = sanitizeNonTieredText(raw);
    assert.match(cleaned, /精選禮品/);
    assert.doesNotMatch(cleaned, /Grand|Small|Medium|First|FT|Guest|pool|tier/i);
  }
  assert.equal(sanitizeNonTieredText("Grand Hyatt Grand FT Hyatt"), "Grand Hyatt 精選禮品 Hyatt");
  const names = "Grand Hyatt、Small World、Grand Seiko、Grand Cinema、Grand Plaza、Grand Lisboa，中獎";
  assert.equal(sanitizeNonTieredText(names), names);
  assert.equal(sanitizeNonTieredText("Grand FT Grand Hyatt quota:42"), "精選禮品 Grand Hyatt");
});
