"use strict";

// Match Cantonese cards and automatic calls to their own pauses. Measured on
// the decoded buffer, before playback starts. Labels and names never enter
// this analysis. If we cannot identify the phrasing, keep the authored move.
const PRESETS = Object.freeze({
  countdown: "roof_open_hype",
  congrats: "greet_wave",
  bonus_hype: "roof_open_hype",
  claim_remind: "greet_wave",
  void_redraw: "void_shrug"
});

// Five fixed public calls. A,E,I,O,U are broad mouth drawings for the
// spoken syllables, not phonetic transcriptions. Their timing is estimated
// inside each measured breath. Only the final audio signal opens the jaw.
const CALLS = Object.freeze({
  auto_open:   ["roof_open_hype", "OOA", "IAAOOE"],
  auto_redraw: ["roof_open_hype", "UAA", "AIUAIAE"],
  auto_single: ["congrats_bow",   "UIA", "AAAAEAA"],
  auto_multi:  ["congrats_bow",   "UIAOA", "AAIIOEOEA"],
  auto_cover:  ["greet_wave",     "OAOAIA", "AAAAOEUIUOOIIEOE"]
});
const isCall = scene => Object.hasOwn(CALLS, scene);
const motionFor = scene => isCall(scene) ? CALLS[scene][0] :
  Object.hasOwn(PRESETS, scene) ? PRESETS[scene] : undefined;

function levels20ms(buffer, short = false) {
  if (!buffer || !Number.isInteger(buffer.sampleRate) || buffer.sampleRate < 8000 ||
      buffer.sampleRate > 192000 || buffer.length < buffer.sampleRate * (short ? 1.4 : 2) ||
      buffer.length > buffer.sampleRate * 10 || buffer.numberOfChannels !== 1 ||
      typeof buffer.getChannelData !== "function") return;
  const samples = buffer.getChannelData(0);
  const length = samples?.length;
  if (!Number.isSafeInteger(length) || length < buffer.sampleRate * (short ? 1.4 : 2) ||
      length > buffer.sampleRate * 10) return;
  const levels = [];
  for (let i = 0; i < length;) {
    const end = Math.min(length, Math.round((levels.length + 1) * buffer.sampleRate / 50));
    const count = end - i;
    if (count <= 0) return;
    let sum = 0;
    for (; i < end; i++) {
      const s = samples[i];
      if (!Number.isFinite(s)) return;
      sum += s * s;
    }
    levels.push(Math.round(100 * Math.min(1, 5.2 * Math.sqrt(sum / count))));
  }
  return levels;
}

function openingPause(gaps, runs) {
  // 「開獎喇！邊位，咁好彩呢？」may hold the second pause longer.
  // Prefer roughly three of nine voiced syllables before the question.
  // If 開獎喇邊位 ran together, keep the authored move and normal jaw.
  const total = runs.reduce((n, r) => n + r.end - r.start, 0);
  let spoken = 0, best, score = Infinity;
  for (const run of runs) {
    spoken += run.end - run.start;
    const ratio = spoken / total;
    if (ratio < 1/6 || ratio > .50) continue;
    const gap = gaps.find(g => g.before === run.end);
    if (!gap) continue;
    const distance = Math.abs(ratio - 1/3) - Math.min(300, gap.length) / 4000;
    if (distance < score) {
      best = gap;
      score = distance;
    }
  }
  return best;
}

function phrasing(scene, levels) {
  if (!Array.isArray(levels) || levels.length < (isCall(scene) ? 70 : 100) || levels.length > 500) return;
  let peak = 0;
  for (const level of levels) {
    if (!Number.isFinite(level) || level < 0 || level > 100) return;
    if (level > peak) peak = level;
  }
  if (peak < 18) return;
  const beats = [];
  for (let i = 0; i < levels.length; i++) {
    if (levels[i] < 8) continue;
    const last = beats.at(-1);
    // Ignore an unvoiced consonant or a small dip between two syllables.
    if (last && i * 20 - last.end < 80) last.end = i * 20 + 20;
    else beats.push({ start: i * 20, end: i * 20 + 20 });
  }
  const runs = beats.filter(r => r.end - r.start >= 60);
  if (runs.length < 2) return;
  const start = runs[0].start, end = runs.at(-1).end;
  if (end - start < (isCall(scene) ? 1350 : 1700) || start > 650 || levels.length * 20 - end > 900) return;
  const gaps = runs.slice(1).map((run, i) =>
    ({ at: run.start, length: run.start - runs[i].end, before: runs[i].end }))
    .sort((a,b) => b.length - a.length);
  if (isCall(scene)) {
    const cover = scene === "auto_cover";
    const first = CALLS[scene][1].length;
    const candidates = gaps.filter(g => g.length >= 100 && g.before - start >= first*100 &&
      g.at - start >= 530 && g.at - start <= first*370+630 &&
      g.at - start <= (end-start)*(cover ? .50 : .66) && end - g.at >= (cover ? 1600 : 800));
    const pause = scene === "auto_open" ? openingPause(candidates, runs) : candidates[0];
    if (pause) return { start, end, breath:pause.before, answer:pause.at };
    return;
  }
  if (scene === "countdown") {
    const parts = gaps.slice(0, 4).sort((a,b) => a.at - b.at);
    if (parts.length !== 4 || parts[0].before - start < 520 ||
        parts[0].at - start < 760 || end - parts[3].at < 280) return;
    for (let i = 1; i < parts.length; i++) {
      const spacing = parts[i].at - parts[i-1].at;
      if (spacing < 280 || spacing > 1200 || parts[i].before - parts[i-1].at > 730) return;
    }
    return { start, end, numbers: parts.slice(0, 3).map(p => p.at), reveal: parts[3].at };
  }
  if (scene === "congrats") {
    const applause = gaps.find(g => g.before - start >= 400 && g.at - start < 1900 &&
      g.length >= 120 && end - g.at > 1450);
    if (applause) return { start, end, applause: applause.at };
  }
  if (scene === "claim_remind" || scene === "void_redraw") {
    // The second clause invites colleagues into the photo, or passes
    // the chance to the next person. Ignore an early interjection (哎呀)
    // and the shorter final pause before 準備補抽.
    const gap = gaps.find(g => g.length >= 120 && g.before - start >= 1000 &&
      g.at - start >= (end-start) * .29 && g.at - start <= (end-start) * .65 &&
      end - g.at >= 1350);
    if (gap) return { start, end, [scene === "claim_remind" ? "photo" : "redraw"]: gap.at };
  }
  if (scene === "bonus_hype") {
    const crowd = gaps.find(g => g.at - start > 1400 && g.at - start < (end - start) * .7 &&
      g.length >= 140 && end - g.at > 1380);
    const thanks = gaps.find(g => g.before - start >= 180 && g.at - start <= 1200 &&
      g.at - start >= 420 && g.length >= 100 && crowd && g.at <= crowd.at - 720);
    if (crowd && thanks) return { start, end, thanks: thanks.at, crowd: crowd.at };
  }
}

function phraseMotion(scene, preset, levels) {
  if (!preset || motionFor(scene) !== preset) return;
  const marks = phrasing(scene, levels);
  if (!marks) return;
  const {start, end, numbers, reveal, thanks, crowd, applause, photo, redraw, answer} = marks;
  const frames = [];
  // Keep the microphone steady. The free arm is mapped to the visible
  // hand/prop travel by Studio, and the audio clock alone owns the mouth.
  function pose(ms, arm, pitch, lift, tilt = 0, gaze = 0, hat = 0) {
    frames.push({ t: Math.round(ms) / 1000, ease: "easeInOut", params: {
      ParamArmL:arm, ParamArmR:.18, ParamAngleY:pitch, ParamEyeBallY:gaze,
      ParamBodyY:lift, ParamAngleZ:tilt, ParamBodyAngleZ:tilt * .52, ParamHatLift:hat
    } });
  }
  pose(start, .08, 0, 0);
  if (answer) {
    const intro = answer - start, rest = end - answer;
    const single = scene === "auto_single";
    const group = scene === "auto_multi";
    const formal = scene === "auto_cover";
    const again = scene === "auto_redraw";
    // Come down for 恭喜, then open the palm to the winner. The group gets
    // two broader invitations to clap. A cover uses a slower second breath.
    if (single || group || formal) {
      pose(start + intro * .23, .34, formal ? 4 : -8, formal ? .04 : -.17, single ? -3 : 2, -.05);
      pose(start + intro * .53, .64, 4, .08, single ? 3 : -3, .12, .1);
      pose(answer - 136, .23, -4, -.10, -2);
      pose(answer + 12, .97, 9, .19, single ? -3 : 5, .18);
      pose(answer + rest * .23, .71, 4, .06, 2);
      pose(answer + rest * .43, single ? .52 : .28, -2, -.06, single ? -3 : 3, -.03);
      pose(answer + rest * .64, group ? .96 : .74, single ? 3 : 8, formal ? .19 : .11, -4, .14, group ? .14 : 0);
      pose(answer + rest * .82, single ? .65 : .46, 1, 0, single ? -5 : 0);
      pose(end - 24, group ? .77 : .43, group ? 4 : -2, .02, 2);
    } else {
      // Raise the fan for the opening and settle into the audience question.
      // A redraw leans the other way, without the previous rejection prop.
      const side = again ? -1 : 1;
      pose(start + intro * .23, .22, -4, -.09, -3 * side);
      pose(start + intro * .52, again ? .67 : .87, again ? 5 : 9, again ? .12 : .23, 4 * side, .25, .16);
      pose(answer - 135, .16, -5, -.15, -4 * side);
      pose(answer + 10, .94, 10, .20, 4 * side, .25, .08);
      pose(answer + rest * .22, .73, 5, .07, 2 * side, .09);
      pose(answer + rest * .43, .46, 1, 0, -4 * side);
      pose(answer + rest * .65, .56, 3, .04, -8 * side, .10);
      pose(answer + rest * .84, .43, 1, 0, -6 * side);
      pose(end - 16, .35, 3, .04, -7 * side, .1);
    }
  } else if (numbers) {
    // Listen for the audience, dip on the three spoken beats, then lift
    // just as 開獎 starts. The gaps are different for each recording.
    pose(start + (numbers[0] - start) * .42, .57, 5, .1, 6, .19);
    pose(numbers[0] - 190, .44, 1, 0, 1);
    for (let i=0; i<3; i++) {
      const t = numbers[i], next = numbers[i+1] ?? reveal;
      // Precede the vowel slightly to allow for the character's eased response.
      pose(t - 13, .27 - i * .06, -4 - i * 1.55, -.11 - i * .05, i === 1 ? -3 : 2);
      if (i < 2) pose(t + (next-t) * .61, .59 + .09 * i, 4 + i, .14, i ? 3 : -2, .12);
    }
    pose(reveal - 142, .04, -1, -.19, -2);
    pose(reveal + 30, .96, 14, .57, 4, .8, .22);
    pose(Math.max(reveal + 182, end - 165), .85, 10, .21, 5, .53, .05);
  } else if (photo) {
    // A beckoning hand, then a small pause and a camera-facing smile.
    const ask = photo - start, rest = end - photo;
    pose(start + ask * .28, .64, 3, .08, -4, .12);
    pose(start + ask * .52, .38, -1, -.03, 2);
    pose(start + ask * .71, .72, 3, .07, -2, .09);
    pose(photo - 150, .21, -3, -.06, -4);
    pose(photo + 12, .98, 9, .19, 5, .2);
    pose(photo + rest * .27, .74, 5, .06, 3, .1);
    pose(photo + rest * .46, .46, 0, 0, 1);
    pose(photo + rest * .71, .84, 4, .09, -5, .07);
    pose(end - 120, .76, 2, .06, -4);
  } else if (redraw) {
    // Keep the first half small and sympathetic. Brighten on the next
    // chance, with a final nod to the operator. No draw command is sent.
    const wait = redraw - start, rest = end - redraw;
    pose(start + wait * .15, .51, -1, .03, -7, -.12, .22);
    pose(start + wait * .34, .4, -2, -.04, 5, -.1, .07);
    pose(start + wait * .59, .28, 2, .03, 3, .16);
    pose(redraw - 175, .11, -5, -.12, -4);
    pose(redraw + 35, .93, 9, .21, 3, .22, .1);
    pose(redraw + rest * .25, .7, 5, .07, 1);
    pose(redraw + rest * .49, .32, 0, 0, -1);
    pose(redraw + rest * .68, .56, -3, -.07, -3);
    pose(end - 128, .8, 7, .18, 4, .12);
  } else if (applause) {
    const gap = applause - start;
    pose(start + gap * .28, .38, -7, -.15, -3, 0, .18);
    pose(start + gap * .66, .78, 6, .14, 3, .14, .11);
    pose(applause - 164, .28, 0, 0, -2);
    pose(applause + 20, .94, 8, .2, 6, .12);
    pose(applause + 364, .46, 2, .02, -4);
    pose(applause + 670, .85, 6, .18, 4);
    pose(applause + (end - applause) * .79, .59, 1, .01, 2);
    pose(end - 112, .27, -4, -.07, 0);
  } else {
    pose(start + (thanks-start) * .32, .41, 9, .23, -3, .29, .17);
    pose(thanks - 86, .21, -2, -.09, -2);
    pose(thanks + 205, .73, 6, .16, 3, .27);
    pose(crowd - 161, .11, -5, -.12, -4);
    pose(crowd + 40, .98, 14, .51, 4, .75, .25);
    pose(crowd + 373, .81, 10, .24, 5, .43);
    pose(crowd + (end-crowd) * .60, .56, 1, .02, -4);
    pose(end - 210, .7, 6, .1, -7, .13);
  }
  pose(Math.min(end + 170, levels.length * 20 - 20), .08, 0, 0);
  if (frames.some((frame,i) => i && frame.t - frames[i-1].t < .089)) return;
  if (redraw) return { frames, marks, question: { untilMs: redraw, prop: "prop_void_sweat" } };
  return { frames, marks };
}

function drawnVowels(cue, marks, levels) {
  const span = cue.segments?.[0];
  if (!span || cue.segments.length !== 1 || span.lang !== "yue" ||
      typeof span.text !== "string" || span.text !== cue.text ||
      span.jyutping || span.visemes || !Number.isFinite(span.startMs) || !Number.isFinite(span.endMs)) return;
  const words = span.text.split("！");
  if (words.at(-1) === "") words.pop();
  const shapes = CALLS[cue.phrase].slice(1);
  if (words.length !== 2 || words.some((w,i) => w.replace(/[？。，、]/gu,"").length !== shapes[i].length)) return;
  const visemes = [];
  const ranges = [[Math.max(span.startMs, marks.start), marks.breath],
    [marks.answer, Math.min(span.endMs, marks.end)]];
  for (let i=0; i<shapes.length; i++) {
    const [start,end] = ranges[i], vowels = shapes[i];
    const first = Math.floor(start/20);
    const local = levels.slice(first, Math.ceil(end/20));
    if (end-start < vowels.length*64 || local.length < vowels.length) return;
    // Skip most of the closed intervals. A tiny weight for low-level
    // consonants prevents a fast syllable from becoming a single frame.
    const weights = local.map(x=> x >= 8 ? 1 : .14);
    const step = weights.reduce((a,b)=>a+b,0) / vowels.length;
    let from = start, sum = 0, cursor = 0;
    for (let n=0; n<vowels.length; n++) {
      while (cursor < weights.length && sum < step*(n+1)) sum += weights[cursor++];
      const to = n===vowels.length-1 ? end : Math.min(end, (first+cursor)*20);
      if (to-from < 40) return;
      visemes.push({startMs:from, endMs:to, viseme:vowels[n]});
      from = to;
    }
  }
  return [{...span, visemes}];
}

function decodedMotion(cue, buffer) {
  if (!cue || cue.nameReading || cue.silent || cue.live || cue.noRig) return;
  const known = !!cue.phrase && isCall(cue.phrase) && !cue.card;
  const scene = known ? cue.phrase : cue.card;
  if (!(known || Object.hasOwn(PRESETS, scene)) || motionFor(scene) !== cue.motionPreset) return;
  const levels = levels20ms(buffer, known);
  const result = phraseMotion(scene, cue.motionPreset, levels);
  if (result && known) {
    const segments = drawnVowels(cue, result.marks, levels);
    if (segments) result.segments = segments;
  }
  return result;
}

module.exports = { levels20ms, phrasing, phraseMotion, decodedMotion };
