import { createHash, randomInt } from 'node:crypto';
import { access, mkdir, readFile, rm } from 'node:fs/promises';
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

export function createQuizService({ store, onProjection = () => {}, watcherStatus = () => ({ running: false }),
  extractQuizRowsImpl = extractQuizRows }) {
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
  async function readRosterSnapshot() {
    const roster = await store.read('roster');
    const participants = Array.isArray(roster?.participants) ? roster.participants : [];
    const byCode = new Map(participants.map(p => [p.gameCode, p]));
    const eligibility = participants.map(p => [p.gameCode, Boolean(p.isGuest), p.eligible !== false]).sort();
    const sha256 = createHash('sha256').update(JSON.stringify(eligibility)).digest('hex');
    return { roster, byCode, sha256 };
  }
  async function admin(state, snapshot) {
    const { byCode: roster } = snapshot ?? await readRosterSnapshot();
    function enrich(row) {
      const { name, department, tableNo, teamId, isGuest, eligible } = roster.get(row.code) || {};
      return { ...row, name, department, tableNo, teamId, isGuest, eligible };
    }
    return { ...state, validation: validateScoringConfig(state.settings), watcherStatus: watcherStatus(),
      ranked: state.ranked.map(enrich), qualifiedTopN: state.qualifiedTopN.map(enrich),
      winners: state.winners.map(enrich) };
  }
  function parseConfig({ mapping, answerKey, questionCount }) {
    return structuredClone({ mapping, answerKey, questionCount });
  }
  async function parseWorkbook(source, expectedSha256, { mapping, answerKey, questionCount }) {
    let parsed;
    try {
      parsed = await extractQuizRowsImpl(source, { mapping, answerKey, questionCount });
      if (parsed.sha256 !== expectedSha256 ||
          (!parsed.usedCorrectCountColumn && parsed.questionColumns.length !== questionCount) ||
          (mapping?.questionColumns && !mapping.correctCountColumn && mapping.questionColumns.length !== questionCount)) {
        throw problem('WORKBOOK_MISMATCH');
      }
    } catch (err) {
      throw Object.assign(problem('QUIZ_XLSX_INVALID', 422), { reason: err.code });
    }
    return parsed;
  }
  function scoreWorkbook(state, receipt, parsed, snapshot) {
    const { config, stats, ...ranking } = rankQuizEntries(parsed.entries, state.settings, snapshot.byCode);
    Object.assign(state, ranking);
    state.lastImport = { ...receipt, rosterSha256: snapshot.sha256, parseMs: parsed.parseMs, stats, warnings: parsed.warnings };
    return { ...state.lastImport, quarantined: ranking.quarantined.map(({ code, sourceRow, reason }) =>
      ({ code, sourceRow, reason })) };
  }

  return {
    async getAdminState() { return admin(await read()); },
    invalidateProjectionCache,
    getCachedProjectionState() { return cachedProjection === null ? null : structuredClone(cachedProjection); },
    async getPublicProjectionState() {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (cachedProjection !== null) return structuredClone(cachedProjection);
        const version = cacheVersion;
        const snapshot = projection(await read());
        if (version === cacheVersion) {
          cachedProjection = snapshot;
          return structuredClone(snapshot);
        }
      }
      if (cachedProjection !== null) return structuredClone(cachedProjection);
      const latest = await read();
      return structuredClone(cachedProjection ?? projection(latest));
    },

    async updateSettings(patch, actor) {
      function prepare(state) {
        if (state.settingsLocked) throw problem('QUIZ_SETTINGS_LOCKED', 409);
        if (!isObject(patch)) throw problem('QUIZ_SETTINGS_INVALID');
        const fields = Object.keys(patch).filter(k => Object.hasOwn(state.settings, k));
        for (const field of fields) state.settings[field] = patch[field];
        return { fields, validation: validate(state.settings) };
      }
      async function save(state, { fields, validation }, recalculated = null) {
        await commit(state, 'QUIZ_SETTINGS', actor, { fields, recalculated });
        return { settings: state.settings, validation };
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const plan = await change(async state => {
          const update = prepare(state);
          if (!state.lastImport || !update.fields.some(k => k !== 'downloadsDir')) {
            return { result: await save(state, update) };
          }
          return { lastImport: state.lastImport, config: parseConfig(state.settings) };
        });
        if (plan.result) return plan.result;
        const { lastImport, config } = plan;
        const key = JSON.stringify(config);
        const parsed = await parseWorkbook(store.importPath(lastImport.savedFile), lastImport.sha256, config);
        const result = await change(async state => {
          const update = prepare(state);
          if (JSON.stringify(state.lastImport) !== JSON.stringify(lastImport) ||
              JSON.stringify(parseConfig(state.settings)) !== key) return null;
          const snapshot = await readRosterSnapshot();
          return save(state, update, scoreWorkbook(state, lastImport, parsed, snapshot));
        });
        if (result) return result;
      }
      throw problem('QUIZ_IMPORT_CHANGED', 409);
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

    async importXlsx({ buffer, filePath, fileName, source = 'manual', actor }) {
      await store.ready;
      const bytes = buffer ?? (filePath && await readFile(outsideRepo(filePath)));
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw problem('QUIZ_XLSX_INVALID', 422);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const original = path.win32.basename(fileName || filePath || 'quiz.xlsx');
      const base = original.replace(/\.xlsx$/i, '').slice(0, 90).replace(/[^\p{L}\p{N}_. -]/gu, '_') || 'quiz';
      const savedFile = sha256.slice(0, 12) + '-' + base + '.xlsx';
      const targetPath = store.importPath(savedFile);

      // Both passes must observe the current lock, duplicate rules and parser settings.
      const inspect = async state => {
        if (state.rankingLocked) throw problem('QUIZ_RANKING_LOCKED', 409);
        const snapshot = await readRosterSnapshot();
        const duplicate = source === 'manual'
          ? state.lastImport?.sha256 === sha256 && state.lastImport.rosterSha256 === snapshot.sha256
          : state.importedHashes.includes(sha256);
        if (duplicate) return { result: { ok: true, duplicateFile: true, state: await admin(state, snapshot) } };
        const config = parseConfig(state.settings);
        const importMarker = JSON.stringify([state.importSeq ?? 0, state.lastImport?.sha256 ?? null,
          state.lastImport?.importedAt ?? null]);
        return { snapshot, config, key: JSON.stringify(config), importMarker };
      };

      for (let attempt = 0; attempt < 3; attempt++) {
        const plan = await change(inspect);
        if (plan.result) return plan.result;
        let parsed;
        try {
          parsed = await parseWorkbook(bytes, sha256, plan.config);
        } catch (err) {
          await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
          throw err;
        }
        const result = await change(async state => {
          const current = await inspect(state);
          if (current.result) return current.result;
          if (current.importMarker !== plan.importMarker) throw problem('QUIZ_IMPORT_CHANGED', 409);
          if (current.key !== plan.key) return null;
          const existed = await access(targetPath).then(() => true, err => {
            if (err.code !== 'ENOENT') throw err;
            return false;
          });
          try {
            await store.saveImport(savedFile, bytes);
            const receipt = { fileName: original, savedFile, sha256, source, importedAt: now() };
            const audit = scoreWorkbook(state, receipt, parsed, current.snapshot);
            if (!state.importedHashes.includes(sha256)) state.importedHashes.push(sha256);
            state.importSeq = (state.importSeq ?? 0) + 1;
            await commit(state, 'QUIZ_IMPORT', actor, audit);
          } catch (err) {
            if (!existed) {
              const persisted = await read().catch(() => null);
              if (persisted && persisted.lastImport?.savedFile !== savedFile) {
                await rm(targetPath, { force: true }).catch(() => {});
              }
            }
            throw err;
          }
          return { ok: true, duplicateFile: false, state: await admin(state, current.snapshot) };
        });
        if (result) return result;
      }
      throw problem('QUIZ_IMPORT_CHANGED', 409);
    },

    lockRanking(actor, expectedSha256) {
      return change(async state => {
        if (!state.lastImport) throw problem('QUIZ_IMPORT_REQUIRED', 409);
        if (expectedSha256 !== undefined && expectedSha256 !== state.lastImport.sha256) {
          throw problem('QUIZ_IMPORT_CHANGED', 409);
        }
        if (!state.rankingLocked) {
          const snapshot = await readRosterSnapshot();
          if (snapshot.roster?.locked === false) throw problem('ROSTER_NOT_LOCKED', 409);
          if (state.lastImport.rosterSha256 !== snapshot.sha256) throw problem('QUIZ_ROSTER_CHANGED', 409);
          state.rankingRosterSha256 = snapshot.sha256;
          state.rankingLocked = true;
          state.rankingLockedAt = now();
          if (!state.settingsLocked) {
            state.settingsLocked = true;
            state.settingsLockedAt = state.rankingLockedAt;
            await store.audit('QUIZ_LOCK_SETTINGS', actor, state.settings);
          }
          await commit(state, 'QUIZ_LOCK_RANKING', actor, { sha256: state.lastImport.sha256,
            rosterSha256: snapshot.sha256, qualifiedCount: state.qualifiedTopN.length });
        }
        return admin(state);
      });
    },

    drawWinners({ count, actor } = {}) {
      return change(async state => {
        if (!state.rankingLocked) throw problem('QUIZ_RANKING_NOT_LOCKED', 409);
        if (state.winners.length) throw problem('QUIZ_ALREADY_DRAWN', 409);
        const snapshot = await readRosterSnapshot();
        if (snapshot.roster?.locked === false) throw problem('ROSTER_NOT_LOCKED', 409);
        // Walk-ins can join after lock. Only the frozen pool must remain eligible.
        for (const { code } of state.qualifiedTopN) {
          const p = snapshot.byCode.get(code);
          if (!p || (p.isGuest && !state.settings.allowGuests) ||
              (p.eligible === false && !state.settings.allowIneligible)) throw problem('QUIZ_ROSTER_CHANGED', 409);
        }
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
