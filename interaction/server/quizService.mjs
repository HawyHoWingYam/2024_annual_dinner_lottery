import { createHash, randomInt } from 'node:crypto';
import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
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

const MAX_QUESTION_COUNT = 200;
const MAX_TOP_N = 10000;
const MAX_PRIZE_COUNT = 1000;
const MAX_IMPORT_BYTES = 15 * 1024 * 1024;
const MAX_IMPORT_ENTRIES = 10000;
const MAX_IMPORTED_HASHES = 500;
const MAX_KEY_LENGTH = 200;
const MAX_WATCH_DIR_LENGTH = 500;
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);
const mappingStrings = new Set(['scoreSheet', 'answersSheet', 'voterKeyColumn', 'answersVoterKeyColumn',
  'nicknameColumn', 'rawScoreColumn', 'correctCountColumn']);

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort()
    .filter(key => value[key] !== undefined)
    .map(key => [key, canonicalize(value[key])]));
}

export function computePoolRevision(state) {
  if (!isObject(state) || !isObject(state.lastImport) ||
      typeof state.lastImport.sha256 !== 'string' || !state.lastImport.sha256) return null;
  const { questionCount, sessionBlocks, speedWeight, rankMode, topN, prizeCount, minCorrect,
    allowGuests, allowIneligible, mapping, answerKey } = state.settings ?? {};
  const settings = canonicalize({ questionCount, sessionBlocks, speedWeight, rankMode, topN,
    prizeCount, minCorrect, allowGuests, allowIneligible, mapping, answerKey });
  const rosterSha256 = state.lastImport.rosterSha256 ?? state.rankingRosterSha256 ?? null;
  const qualifiedTopN = (Array.isArray(state.qualifiedTopN) ? state.qualifiedTopN : [])
    .map(({ code, rank, displayScore, correctCount, rawScore }) =>
      ({ code, rank, displayScore, correctCount, rawScore }));
  return createHash('sha256').update(JSON.stringify({
    workbookSha256: state.lastImport.sha256, settings, rosterSha256, qualifiedTopN,
  })).digest('hex');
}

function plainRecord(value) {
  return isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).every(key => typeof key === 'string' && !forbiddenKeys.has(key));
}

const shortString = s => typeof s === 'string' && s.length <= MAX_KEY_LENGTH && !s.includes('\0');
const validKey = s => shortString(s) && s.trim().length > 0;

function validAnswers(value) {
  return plainRecord(value) && Object.keys(value).length <= MAX_QUESTION_COUNT &&
    Object.getOwnPropertyNames(value).every(key => validKey(key) && shortString(value[key]));
}

function validMapping(mapping) {
  return plainRecord(mapping) && Object.getOwnPropertyNames(mapping).every(key => {
    const value = mapping[key];
    if (key === 'answerKey') return validAnswers(value);
    if (key === 'questionColumns') {
      return Array.isArray(value) && value.length <= MAX_QUESTION_COUNT &&
        Array.from(value).every(validKey) && new Set(value).size === value.length;
    }
    return mappingStrings.has(key) && validKey(value);
  });
}

function validBounds({ questionCount, sessionBlocks, speedWeight, topN, prizeCount }) {
  return positive(questionCount) && questionCount <= MAX_QUESTION_COUNT && [1, 2].includes(sessionBlocks) &&
    Number.isSafeInteger(speedWeight) && speedWeight >= 0 && speedWeight <= 50 && speedWeight % 5 === 0 &&
    positive(topN) && topN <= MAX_TOP_N && positive(prizeCount) && prizeCount <= MAX_PRIZE_COUNT;
}

function validate(settings) {
  const { downloadsDir, mapping, answerKey } = settings;
  if (!validBounds(settings) || typeof downloadsDir !== 'string' || downloadsDir.length > MAX_WATCH_DIR_LENGTH ||
      (mapping !== null && !validMapping(mapping)) || (answerKey !== null && !validAnswers(answerKey))) {
    throw problem('QUIZ_SETTINGS_INVALID');
  }
  if (downloadsDir) safeWatchDir(downloadsDir);
  try { return validateScoringConfig(settings); }
  catch { throw problem('QUIZ_SETTINGS_INVALID'); }
}

function checkSize(size) {
  if (!size) throw problem('QUIZ_XLSX_INVALID', 422);
  if (size > MAX_IMPORT_BYTES) throw problem('BODY_TOO_LARGE', 413);
}

async function importBytes(buffer, filePath) {
  if (buffer !== undefined) {
    if (!(buffer instanceof Uint8Array)) throw problem('QUIZ_XLSX_INVALID', 422);
    checkSize(buffer.length);
    return buffer;
  }
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    throw problem('QUIZ_XLSX_INVALID', 422);
  }
  const file = outsideRepo(filePath);
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw problem('QUIZ_XLSX_INVALID', 422);
  checkSize(info.size);
  const bytes = await readFile(file);
  checkSize(bytes.length);
  return bytes;
}

function projection(state) {
  try {
    return buildProjection(state);
  } catch {
    throw problem('UNSAFE_PROJECTION', 500);
  }
}

function buildProjection(state) {
  if (!isObject(state) || !isObject(state.settings) || !validBounds(state.settings) ||
      ![state.ranked, state.qualifiedTopN, state.winners].every(Array.isArray) ||
      state.qualifiedTopN.length > state.ranked.length) throw problem('UNSAFE_PROJECTION', 500);

  function grouped(code) {
    if (typeof code !== 'string') throw problem('UNSAFE_PROJECTION', 500);
    return formatGroupedCode(code);
  }
  const unique = rows => new Set(rows.map(row => row.codeGrouped)).size === rows.length;
  if (!state.winners.every(({ claimedAt }) => claimedAt === null ||
      (typeof claimedAt === 'string' && claimedAt.trim()))) throw problem('UNSAFE_PROJECTION', 500);
  const { stageView, rankingLocked, ranked, qualifiedTopN, cutoffRank, cutoffScoreDisplay } = state;
  const { questionCount, sessionBlocks, speedWeight, rankMode, topN, prizeCount } = state.settings;
  const result = {
    stageView, rankingLocked,
    settingsSummary: { questionCount, sessionBlocks, speedWeight, rankMode, topN, prizeCount },
    stats: { totalValid: ranked.length, qualifiedCount: qualifiedTopN.length, cutoffRank, cutoffScoreDisplay },
    top10: ranked.slice(0, 10).map(({ rank, code, displayScore, correctCount }) =>
      ({ rank, codeGrouped: grouped(code), displayScore, correctCount })),
    winners: state.winners.map(({ order, code, rank, displayScore, claimedAt }) =>
      ({ order, codeGrouped: grouped(code), rank, displayScore, claimed: claimedAt !== null })),
  };
  // Fail closed even if a stored scalar was replaced by a string or nested object.
  const score = s => typeof s === 'string' && /^\d+\.\d{2}$/.test(s);
  if (!views.includes(stageView) || typeof rankingLocked !== 'boolean' ||
      !['weighted', 'lexicographic'].includes(rankMode) ||
      !unique(result.top10) || !unique(result.winners) ||
      result.top10.some((row, i, rows) => i && row.rank < rows[i - 1].rank) ||
      (cutoffRank !== null && !positive(cutoffRank)) || (cutoffScoreDisplay !== null && !score(cutoffScoreDisplay)) ||
      !result.top10.every(r => positive(r.rank) && positive(r.correctCount) && score(r.displayScore)) ||
      !result.winners.every((w, i) => w.order === i + 1 && positive(w.rank) && score(w.displayScore)) ||
      /name|department|participantId|ticket_?no|(?:FFT|SPT|GST)-|secret|token|voterKey|claimedBy|actor|answerKey|downloadsDir|tableNo|teamId|isGuest|eligible|\btier\b|\bpool\b|頭獎|特等獎|[一二三]等獎|大獎|小獎/i.test(JSON.stringify(result))) {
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
  async function commit(state, action, actor, details, { extraAudits = [], onWriteFailure = null } = {}) {
    const snapshot = projection(state);
    let written = false;
    invalidateProjectionCache();
    try {
      await store.write('quiz', state);
      written = true;
    } finally {
      // A cold read started during the write may still hold the previous file.
      invalidateProjectionCache();
      if (!written && onWriteFailure) {
        try { await onWriteFailure(); } catch { /* Preserve the write error. */ }
      }
    }
    cachedProjection = snapshot;
    for (const [event, data] of extraAudits) await store.audit(event, actor, data);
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
    const poolRevision = computePoolRevision(state);
    const { byCode: roster } = snapshot ?? await readRosterSnapshot();
    function enrich(row) {
      const { name, department, tableNo, teamId, isGuest, eligible } = roster.get(row.code) || {};
      return { ...row, name, department, tableNo, teamId, isGuest, eligible };
    }
    return { ...state, poolRevision, validation: validateScoringConfig(state.settings), watcherStatus: watcherStatus(),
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
      if (!Array.isArray(parsed?.entries) || parsed.entries.length > MAX_IMPORT_ENTRIES) {
        throw problem('TOO_MANY_ROWS');
      }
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
        if (state.settingsLocked || state.rankingLocked) throw problem('QUIZ_SETTINGS_LOCKED', 409);
        if (!plainRecord(patch)) throw problem('QUIZ_SETTINGS_INVALID');
        const fields = Object.keys(patch).filter(k => Object.hasOwn(state.settings, k));
        for (const field of fields) state.settings[field] = patch[field];
        return { fields, validation: validate(state.settings) };
      }
      async function save(state, { fields, validation }, recalculated = null) {
        await commit(state, 'QUIZ_SETTINGS', actor, { fields, recalculated });
        return { settings: state.settings, validation, poolRevision: computePoolRevision(state) };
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

    async importXlsx({ buffer, filePath, fileName, source = 'manual', actor } = {}) {
      if (source !== 'manual' && source !== 'watcher') throw problem('QUIZ_IMPORT_SOURCE_INVALID');
      if (fileName != null && (typeof fileName !== 'string' || fileName.length > 260 || fileName.includes('\0'))) {
        throw problem('QUIZ_XLSX_INVALID', 422);
      }
      await store.ready;
      const bytes = await importBytes(buffer, filePath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const original = path.win32.basename(fileName || (typeof filePath === 'string' && filePath) || 'quiz.xlsx');
      const base = original.replace(/\.xlsx$/i, '').slice(0, 90).replace(/[^\p{L}\p{N}_. -]/gu, '_')
        .replace(/^[\s.]+|[\s.]+$/g, '') || 'quiz';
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
          const receipt = { fileName: original, savedFile, sha256, source, importedAt: now() };
          const audit = scoreWorkbook(state, receipt, parsed, current.snapshot);
          state.importedHashes = [...state.importedHashes.filter(hash => hash !== sha256), sha256]
            .slice(-MAX_IMPORTED_HASHES);
          state.importSeq = (state.importSeq ?? 0) + 1;
          projection(state);
          const existedBefore = await lstat(targetPath).then(() => true, err => {
            if (err.code !== 'ENOENT') throw err;
            return false;
          });
          await store.saveImport(savedFile, bytes);
          await commit(state, 'QUIZ_IMPORT', actor, audit, {
            onWriteFailure: !existedBefore ? () => rm(targetPath, { force: true }) : null,
          });
          return { ok: true, duplicateFile: false, state: await admin(state, current.snapshot) };
        });
        if (result) return result;
      }
      throw problem('QUIZ_IMPORT_CHANGED', 409);
    },

    lockRanking(actor, expectedSha256, expectedPoolRevision) {
      const options = plainRecord(expectedSha256) &&
        ('expectedSha256' in expectedSha256 || 'expectedPoolRevision' in expectedSha256);
      const sha = options ? expectedSha256.expectedSha256 : expectedSha256;
      const poolRev = options ? expectedSha256.expectedPoolRevision : expectedPoolRevision;
      return change(async state => {
        if (!state.lastImport) throw problem('QUIZ_IMPORT_REQUIRED', 409);
        if (sha !== undefined && (typeof sha !== 'string' || sha !== state.lastImport.sha256)) {
          throw problem('QUIZ_IMPORT_CHANGED', 409);
        }
        const currentPoolRevision = computePoolRevision(state);
        if (poolRev !== undefined && (typeof poolRev !== 'string' || !currentPoolRevision || poolRev !== currentPoolRevision)) {
          throw problem('QUIZ_POOL_CHANGED', 409);
        }
        if (!state.rankingLocked) {
          const snapshot = await readRosterSnapshot();
          if (snapshot.roster?.locked === false) throw problem('ROSTER_NOT_LOCKED', 409);
          if (state.lastImport.rosterSha256 !== snapshot.sha256) throw problem('QUIZ_ROSTER_CHANGED', 409);
          state.rankingRosterSha256 = snapshot.sha256;
          state.rankingPoolRevision = currentPoolRevision;
          state.rankingLocked = true;
          state.rankingLockedAt = now();
          const autoLockedSettings = !state.settingsLocked;
          if (autoLockedSettings) {
            state.settingsLocked = true;
            state.settingsLockedAt = state.rankingLockedAt;
          }
          await commit(state, 'QUIZ_LOCK_RANKING', actor, { sha256: state.lastImport.sha256,
            rosterSha256: snapshot.sha256, poolRevision: currentPoolRevision, qualifiedCount: state.qualifiedTopN.length }, {
            extraAudits: autoLockedSettings ? [['QUIZ_LOCK_SETTINGS', state.settings]] : [],
          });
        }
        return admin(state);
      });
    },

    drawWinners({ count, actor } = {}) {
      return change(async state => {
        if (!state.rankingLocked) throw problem('QUIZ_RANKING_NOT_LOCKED', 409);
        if (!state.lastImport?.sha256) throw problem('QUIZ_IMPORT_REQUIRED', 409);
        if (state.winners.length) throw problem('QUIZ_ALREADY_DRAWN', 409);
        const requested = count ?? state.settings.prizeCount;
        if (!positive(requested) || requested > MAX_PRIZE_COUNT) throw problem('QUIZ_DRAW_COUNT_INVALID');
        if (!Array.isArray(state.qualifiedTopN)) throw problem('QUIZ_STATE_CORRUPT', 500);
        const seen = new Set();
        for (const row of state.qualifiedTopN) {
          const code = row?.code;
          if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !normalizeGameCode(code).valid || seen.has(code)) {
            throw problem('QUIZ_STATE_CORRUPT', 500);
          }
          seen.add(code);
        }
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

    claimPrize({ gameCode, actor } = {}) {
      return change(async state => {
        if (typeof gameCode !== 'string' && !Number.isSafeInteger(gameCode)) throw problem('INVALID_GAME_CODE');
        const { normalized, valid } = normalizeGameCode(gameCode);
        if (!valid) throw problem('INVALID_GAME_CODE');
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
