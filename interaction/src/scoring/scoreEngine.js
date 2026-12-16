import { normalizeGameCode } from './codeCheck.js';

function checkInteger(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} must be a safe integer in [${min}, ${max}]`);
  }
}

function checkWeight(weight) {
  checkInteger(weight, 'speedWeight', 0, 50);
  if (weight % 5 !== 0) throw new RangeError('speedWeight must be a multiple of 5');
}

export function validateScoringConfig({
  questionCount = 6, speedWeight = 15, rankMode = 'weighted', topN = 50,
  minCorrect = 1, allowGuests = true, allowIneligible = true,
} = {}) {
  checkInteger(questionCount, 'questionCount', 1);
  checkInteger(topN, 'topN', 1);
  checkInteger(minCorrect, 'minCorrect', 1, questionCount);
  checkWeight(speedWeight);
  if (!['weighted', 'lexicographic'].includes(rankMode)) {
    throw new TypeError('rankMode must be weighted or lexicographic');
  }
  if (typeof allowGuests !== 'boolean' || typeof allowIneligible !== 'boolean') {
    throw new TypeError('allowGuests and allowIneligible must be booleans');
  }
  const accuracyStrictlyDominates = rankMode === 'lexicographic' || speedWeight * questionCount < 100;
  let crossoverWarning = null;
  if (!accuracyStrictlyDominates) {
    const q = questionCount;
    const fast = BigInt(q - 1) * 100n;
    const slow = BigInt(q) * BigInt(100 - speedWeight);
    crossoverWarning = `${q-1}/${q} fast = ${fast}.00 ${fast > slow ? '>' : '='} ${q}/${q} slow = ${slow}.00`;
  }
  return {
    questionCount, speedWeight, rankMode, topN, minCorrect, allowGuests, allowIneligible,
    accuracyStrictlyDominates, crossoverWarning,
  };
}

export function computeScore500(correctCount, rawScore, speedWeight) {
  checkInteger(correctCount, 'correctCount');
  checkInteger(rawScore, 'rawScore', 500 * correctCount, 1000 * correctCount);
  checkWeight(speedWeight);
  const score = (50000 - 1000 * speedWeight) * correctCount + speedWeight * rawScore;
  checkInteger(score, 'score500');
  return score;
}

export function formatScore500(score500) {
  checkInteger(score500, 'score500');
  const hundredths = score500 % 5 === 0 ? score500 / 5 : Number((BigInt(score500) + 2n) / 5n);
  return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`;
}

function rosterReason(code, roster, config) {
  if (!roster) return null;
  const participant = roster.get(code);
  if (!participant) return 'UNPAIRED_CODE';
  if (participant.isGuest && !config.allowGuests) return 'GUEST_EXCLUDED';
  if (participant.eligible === false && !config.allowIneligible) return 'INELIGIBLE_EXCLUDED';
  return null;
}

export function rankQuizEntries(rawEntries, config, rosterByCode = null) {
  const settings = validateScoringConfig(config);
  const { questionCount, speedWeight, minCorrect, topN, rankMode } = settings;
  const codes = rawEntries.map(row => normalizeGameCode(row.rawCode));
  const counts = new Map();
  for (const { normalized, valid } of codes) {
    if (valid) counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
  }

  const ranked = [];
  const quarantined = [];
  const reasonCounts = {};
  rawEntries.forEach((entry, index) => {
    const { normalized: code, valid, reason: codeReason } = codes[index];
    const { correctCount, rawScore } = entry;
    let reason = null;
    if (!valid) reason = codeReason;
    else if (counts.get(code) > 1) reason = 'DUPLICATE_CODE';
    else reason = rosterReason(code, rosterByCode, settings);

    let score500;
    if (!reason) {
      try {
        checkInteger(correctCount, 'correctCount', 0, questionCount);
        score500 = computeScore500(correctCount, rawScore, speedWeight);
        if (correctCount < minCorrect) reason = 'BELOW_MIN_CORRECT';
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        reason = 'OUT_OF_RANGE_SCORE';
      }
    }
    if (reason) {
      quarantined.push({ ...entry, code, reason });
      reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    } else {
      ranked.push({ ...entry, code, score500, displayScore: formatScore500(score500) });
    }
  });

  const byAccuracy = (a, b) => b.correctCount - a.correctCount || b.rawScore - a.rawScore;
  const compareRank = rankMode === 'weighted' ? (a, b) => b.score500 - a.score500 : byAccuracy;
  ranked.sort((a, b) => compareRank(a, b) || byAccuracy(a, b) || a.code.localeCompare(b.code));
  ranked.forEach((row, index) => {
    const prev = ranked[index - 1];
    row.rank = prev && compareRank(prev, row) === 0 ? prev.rank : index + 1;
  });
  // Competition ranks include all ties at the boundary, even across different C/S pairs.
  const qualifiedTopN = ranked.filter(row => row.rank <= topN);
  const cutoff = qualifiedTopN.at(-1);
  const validCodes = codes.filter(code => code.valid).length;
  const stats = {
    total: rawEntries.length, validCodes, invalidCodes: rawEntries.length - validCodes,
    duplicateCodes: [...counts.values()].filter(n => n > 1).length,
    duplicateRows: reasonCounts.DUPLICATE_CODE ?? 0,
    excludedZeroOrBelowMin: reasonCounts.BELOW_MIN_CORRECT ?? 0,
    qualified: ranked.length, qualifiedTopN: qualifiedTopN.length,
    quarantined: quarantined.length, reasonCounts,
  };
  return {
    config: settings, stats, ranked, qualifiedTopN, quarantined,
    cutoffRank: cutoff?.rank ?? null, cutoffScoreDisplay: cutoff?.displayScore ?? null,
  };
}
