"use strict";

// Match five Cantonese cards to their own pauses. Times are measured on
// the decoded buffer, before playback starts. Labels and names never enter
// this analysis. If we cannot identify the phrasing, keep the authored move.
const PRESETS = Object.freeze({
  countdown: "roof_open_hype",
  congrats: "greet_wave",
  bonus_hype: "roof_open_hype",
  claim_remind: "greet_wave",
  void_redraw: "void_shrug"
});

function levels20ms(buffer) {
  if (!buffer || !Number.isInteger(buffer.sampleRate) || buffer.sampleRate < 8000 ||
      buffer.sampleRate > 192000 || buffer.length < buffer.sampleRate * 2 ||
      buffer.length > buffer.sampleRate * 10 || buffer.numberOfChannels !== 1 ||
      typeof buffer.getChannelData !== "function") return;
  const samples = buffer.getChannelData(0);
  const levels = [];
  for (let i = 0; i < samples.length;) {
    const end = Math.min(samples.length, Math.round((levels.length + 1) * buffer.sampleRate / 50));
    const count = end - i;
    let sum = 0;
    for (; i < end; i++) sum += samples[i] * samples[i];
    levels.push(Math.round(100 * Math.min(1, 5.2 * Math.sqrt(sum / count))));
  }
  return levels;
}

function phrasing(scene, levels) {
  if (!Array.isArray(levels) || levels.length < 100 || levels.length > 500 ||
      !levels.every(x => Number.isFinite(x) && x >= 0 && x <= 100) ||
      Math.max(...levels) < 18) return;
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
  if (end - start < 1700 || start > 650 || levels.length * 20 - end > 900) return;
  const gaps = runs.slice(1).map((run, i) =>
    ({ at: run.start, length: run.start - runs[i].end, before: runs[i].end }))
    .sort((a,b) => b.length - a.length);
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
  if (!Object.hasOwn(PRESETS, scene) || PRESETS[scene] !== preset) return;
  const marks = phrasing(scene, levels);
  if (!marks) return;
  const {start, end, numbers, reveal, thanks, crowd, applause, photo, redraw} = marks;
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
  if (numbers) {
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

function decodedMotion(cue, buffer) {
  if (!cue || cue.nameReading || cue.silent || cue.live || cue.noRig ||
      !Object.hasOwn(PRESETS, cue.card) || PRESETS[cue.card] !== cue.motionPreset) return;
  return phraseMotion(cue.card, cue.motionPreset, levels20ms(buffer));
}

module.exports = { levels20ms, phrasing, phraseMotion, decodedMotion };
