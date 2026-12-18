import { createHash, randomInt } from 'node:crypto';
import { access, readFile, rm } from 'node:fs/promises';
import { safeWatchDir } from './downloadsWatcher.mjs';
import path from 'node:path';
import { formatGroupedCode, normalizeGameCode } from '../src/scoring/codeCheck.js';
import { extractQuizRows } from '../src/scoring/mentiXlsx.js';
import { rankQuizEntries, validateScoringConfig } from '../src/scoring/scoreEngine.js';
import { outsideRepo, problem } from './store.mjs';

const views = ['standby', 'leaderboard', 'draw', 'race'];
const now = () => new Date().toISOString();
const positive = n => Number.isSafeInteger(n) && n > 0;
const isObject = v => v && typeof v === 'object' && !Array.isArray(v);

function validate(settings) {
  const { sessionBlocks, prizeCount, downloadsDir, mapping, answerKey } = settings;
  if (![1, 2].includes(sessionBlocks) || !positive(prizeCount) || typeof downloadsDir !== 'string' ||
      (mapping !== null && !isObject(mapping)) || (answerKey !== null && !isObject(answerKey))) {
    throw problem('QUIZ_SETTINGS_INVALID');
  }
  if (downloadsDir) safeWatchDir(downloadsDir);
  try { return validateScoringConfig(settings); }
  catch { throw problem('QUIZ_SETTINGS_INVALID'); }
}

function projection(state) {
  const { stageView, rankingLocked, ranked, qualifiedTopN, cutoffRank, cutoffScoreDisplay } = state;
  const { questionCount, sessionBlocks, speedWeight, rankMode, topN, prizeCount } = state.settings;
  const result = {
    stageView, rankingLocked,
    settingsSummary: { questionCount, sessionBlocks, speedWeight, rankMode, topN, prizeCount },
    stats: { totalValid: ranked.length, qualifiedCount: qualifiedTopN.length, cutoffRank, cutoffScoreDisplay },
    top10: ranked.slice(0, 10).map(({ rank, code, displayScore, correctCount }) =>
      ({ rank, codeGrouped: formatGroupedCode(code), displayScore, correctCount })),
    winners: state.winners.map(({ order, code, rank, displayScore, claimedAt }) =>
      ({ order, codeGrouped: formatGroupedCode(code), rank, displayScore, claimed: claimedAt !== null })),
  };
  // Fail closed even if a stored scalar was replaced by a string or nested object.
  const score = s => typeof s === 'string' && /^\d+\.\d{2}$/.test(s);
  if (!views.includes(stageView) || typeof rankingLocked !== 'boolean' ||
      !['weighted', 'lexicographic'].includes(rankMode) ||
      ![questionCount, sessionBlocks, speedWeight, topN, prizeCount].every(Number.isSafeInteger) ||
      (cutoffRank !== null && !positive(cutoffRank)) || (cutoffScoreDisplay !== null && !score(cutoffScoreDisplay)) ||
      !result.top10.every(r => positive(r.rank) && positive(r.correctCount) && score(r.displayScore)) ||
      !result.winners.every(w => positive(w.order) && positive(w.rank) && score(w.displayScore)) ||
      /name|department|participantId|ticket_?no|(?:FFT|SPT|GST)-|secret|token/i.test(JSON.stringify(result))) {
    throw problem('UNSAFE_PROJECTION', 500);
  }
  return result;
}

export function createQuizService({ store, onProjection = () => {}, watcherStatus = () => ({ running: false }) }) {
  let cachedProjection = null;
  let cacheVersion = 0;
  function invalidateProjectionCache() {
    cachedProjection = null;
    cacheVersion++;
  }
  const read = async () => {
    await store.ready;
    return store.read('quiz');
  };
  const change = fn => store.withLock(async () => fn(await read()));
  async function commit(state, action, actor, details) {
    const snapshot = projection(state);
    invalidateProjectionCache();
    try {
      await store.write('quiz', state);
    } finally {
      // A cold read started during the write may still hold the previous file.
      invalidateProjectionCache();
    }
    cachedProjection = snapshot;
    await store.audit(action, actor, details);
    onProjection(structuredClone(snapshot));
  }
  async function rosterByCode() {
    const { participants } = await store.read('roster');
    return new Map(participants.map(p => [p.gameCode, p]));
  }
  async function admin(state) {
    const roster = await rosterByCode();
    function enrich(row) {
      const { name, department, tableNo, teamId, isGuest, eligible } = roster.get(row.code) || {};
      return { ...row, name, department, tableNo, teamId, isGuest, eligible };
    }
    return { ...state, validation: validateScoringConfig(state.settings), watcherStatus: watcherStatus(),
      ranked: state.ranked.map(enrich), qualifiedTopN: state.qualifiedTopN.map(enrich),
      winners: state.winners.map(enrich) };
  }
  async function scoreWorkbook(state, receipt) {
    const { mapping, answerKey, questionCount } = state.settings;
    const saved = store.importPath(receipt.savedFile);
    let parsed;
    try {
      parsed = await extractQuizRows(saved, { mapping, answerKey, questionCount });
      if (parsed.sha256 !== receipt.sha256 ||
          (!parsed.usedCorrectCountColumn && parsed.questionColumns.length !== questionCount) ||
          (mapping?.questionColumns && !mapping.correctCountColumn && mapping.questionColumns.length !== questionCount)) {
        throw problem('WORKBOOK_MISMATCH');
      }
    } catch (err) {
      throw Object.assign(problem('QUIZ_XLSX_INVALID', 422), { reason: err.code });
    }
    const { config, stats, ...ranking } = rankQuizEntries(parsed.entries, state.settings, await rosterByCode());
    Object.assign(state, ranking);
    state.lastImport = { ...receipt, parseMs: parsed.parseMs, stats, warnings: parsed.warnings };
    return { ...state.lastImport, quarantined: ranking.quarantined.map(({ code, sourceRow, reason }) =>
      ({ code, sourceRow, reason })) };
  }

  return {
    async getAdminState() { return admin(await read()); },
    invalidateProjectionCache,
    async getPublicProjectionState() {
      if (cachedProjection !== null) return structuredClone(cachedProjection);
      const version = cacheVersion;
      const snapshot = projection(await read());
      if (version === cacheVersion) cachedProjection = snapshot;
      return structuredClone(snapshot);
    },

    updateSettings(patch, actor) {
      return change(async state => {
        if (state.settingsLocked) throw problem('QUIZ_SETTINGS_LOCKED', 409);
        if (!isObject(patch)) throw problem('QUIZ_SETTINGS_INVALID');
        const fields = Object.keys(patch).filter(k => Object.hasOwn(state.settings, k));
        for (const field of fields) state.settings[field] = patch[field];
        const validation = validate(state.settings);
        // Unlocked rehearsal edits must never leave a stale pool under different rules.
        const recalculated = state.lastImport && fields.some(k => k !== 'downloadsDir')
          ? await scoreWorkbook(state, state.lastImport) : null;
        await commit(state, 'QUIZ_SETTINGS', actor, { fields, recalculated });
        return { settings: state.settings, validation };
      });
    },

    lockSettings(actor) {
      return change(async state => {
        const validation = validate(state.settings);
        if (!state.settingsLocked) {
          state.settingsLocked = true;
          state.settingsLockedAt = now();
          await commit(state, 'QUIZ_LOCK_SETTINGS', actor, state.settings);
        }
        return { settingsLocked: true, settingsLockedAt: state.settingsLockedAt, settings: state.settings, validation };
      });
    },

    importXlsx({ buffer, filePath, fileName, source = 'manual', actor }) {
      return change(async state => {
        if (state.rankingLocked) throw problem('QUIZ_RANKING_LOCKED', 409);
        const bytes = buffer ?? (filePath && await readFile(outsideRepo(filePath)));
        if (!(bytes instanceof Uint8Array) || !bytes.length) throw problem('QUIZ_XLSX_INVALID', 422);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const isDuplicate = source === 'manual'
          ? state.lastImport?.sha256 === sha256
          : state.importedHashes.includes(sha256);
        if (isDuplicate) return { ok: true, duplicateFile: true, state: await admin(state) };
        const original = path.win32.basename(fileName || filePath || 'quiz.xlsx');
        const base = original.replace(/\.xlsx$/i, '').slice(0, 90).replace(/[^\p{L}\p{N}_. -]/gu, '_') || 'quiz';
        const savedFile = sha256.slice(0, 12) + '-' + base + '.xlsx';
        const targetPath = store.importPath(savedFile);
        const existed = await access(targetPath).then(() => true, () => false);
        await store.saveImport(savedFile, bytes);
        let audit;
        try {
          audit = await scoreWorkbook(state, { fileName: original, savedFile, sha256, source, importedAt: now() });
        } catch (err) {
          if (!existed) await rm(targetPath, { force: true });
          throw err;
        }
        if (!state.importedHashes.includes(sha256)) state.importedHashes.push(sha256);
        await commit(state, 'QUIZ_IMPORT', actor, audit);
        return { ok: true, duplicateFile: false, state: await admin(state) };
      });
    },

    lockRanking(actor, expectedSha256) {
      return change(async state => {
        if (!state.lastImport) throw problem('QUIZ_IMPORT_REQUIRED', 409);
        if (expectedSha256 !== undefined && expectedSha256 !== state.lastImport.sha256) {
          throw problem('QUIZ_IMPORT_CHANGED', 409);
        }
        if (!state.rankingLocked) {
          state.rankingLocked = true;
          state.rankingLockedAt = now();
          if (!state.settingsLocked) {
            state.settingsLocked = true;
            state.settingsLockedAt = state.rankingLockedAt;
            await store.audit('QUIZ_LOCK_SETTINGS', actor, state.settings);
          }
          await commit(state, 'QUIZ_LOCK_RANKING', actor, { sha256: state.lastImport.sha256,
            qualifiedCount: state.qualifiedTopN.length });
        }
        return admin(state);
      });
    },

    drawWinners({ count, actor } = {}) {
      return change(async state => {
        if (!state.rankingLocked) throw problem('QUIZ_RANKING_NOT_LOCKED', 409);
        if (state.winners.length) throw problem('QUIZ_ALREADY_DRAWN', 409);
        const pool = [...state.qualifiedTopN];
        if (!pool.length) throw problem('NO_QUALIFIED_ENTRANTS', 409);
        const requested = count ?? state.settings.prizeCount;
        if (!positive(requested)) throw problem('QUIZ_DRAW_COUNT_INVALID');
        const drawnAt = now();
        // Partial Fisher–Yates. The remaining suffix contains every undrawn code once.
        for (let i = 0; i < Math.min(requested, pool.length); i++) {
          const j = randomInt(i, pool.length);
          [pool[i], pool[j]] = [pool[j], pool[i]];
          const { code, rank, displayScore, correctCount, rawScore } = pool[i];
          state.winners.push({ order: i + 1, code, rank, displayScore, correctCount, rawScore,
            drawnAt, claimedAt: null, claimedBy: null });
        }
        await commit(state, 'QUIZ_DRAW', actor, { winners: state.winners, sha256: state.lastImport.sha256 });
        return { winners: state.winners };
      });
    },

    claimPrize({ gameCode, actor }) {
      return change(async state => {
        const { normalized } = normalizeGameCode(gameCode);
        const winner = state.winners.find(w => w.code === normalized);
        if (!winner) throw problem('WINNER_NOT_FOUND', 404);
        if (winner.claimedAt !== null) throw problem('ALREADY_CLAIMED', 409);
        winner.claimedAt = now();
        winner.claimedBy = typeof actor === 'string' && actor.trim() ? actor.trim().slice(0, 100) : 'A3';
        await commit(state, 'QUIZ_CLAIM', actor, { code: winner.code, claimedAt: winner.claimedAt });
        return { winner };
      });
    },

    setStageView(view, actor) {
      return change(async state => {
        if (!views.includes(view)) throw problem('QUIZ_VIEW_INVALID');
        state.stageView = view;
        await commit(state, 'QUIZ_STAGE_VIEW', actor, { view });
        return { stageView: view };
      });
    },
  };
}
