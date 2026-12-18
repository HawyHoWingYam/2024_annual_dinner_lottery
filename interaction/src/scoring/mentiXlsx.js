import { constants as bufferConstants } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function valueOfCell(cell) {
  const value = cell?.value;
  if (value?.formula != null || value?.sharedFormula != null) return cell.result ?? value.result;
  return value;
}

function formatCellScalar(value) {
  if (value instanceof Date || Object.prototype.toString.call(value) === '[object Date]') {
    return typeof value.getTime === 'function' && Number.isFinite(value.getTime()) ? value.toISOString() : '';
  }
  // In particular, never trim a join key or silently pad a numeric nickname.
  return String(value);
}

export function cellToCleanString(cell) {
  const value = valueOfCell(cell);
  if (value == null) return '';
  if (value.richText) return value.richText.map(run => run.text).join('');
  if (value.hyperlink) return formatCellScalar(value.text ?? cell.text ?? '');
  if (value.error) return String(value.error);
  return formatCellScalar(value);
}

export const XLSX_ARCHIVE_LIMITS = Object.freeze({
  maxEntries: 500,
  maxUncompressedBytes: 64 * 1024 * 1024,
  ratioThresholdBytes: 5 * 1024 * 1024,
  maxCompressionRatio: 100,
});

function unsafeArchive() {
  throw Object.assign(new Error('XLSX_UNSAFE_ARCHIVE'), { code: 'XLSX_UNSAFE_ARCHIVE', status: 422 });
}

function directory(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  let end = buf.length - 22;
  while (end >= min && (buf.readUInt32LE(end) !== 0x06054b50 ||
      end + 22 + buf.readUInt16LE(end + 20) !== buf.length)) end--;
  if (end < min) unsafeArchive();

  const fields = [2, 2, 2, 2, 4, 4];
  let cursor = end + 4;
  const values = fields.map(width => {
    const value = buf.readUIntLE(cursor, width);
    cursor += width;
    return value === (width === 2 ? 0xffff : 0xffffffff) ? null : BigInt(value);
  });
  let boundary = BigInt(end);
  if (values.includes(null)) {
    const locator = end - 20;
    if (locator < 0 || buf.readUInt32LE(locator) !== 0x07064b50 ||
        buf.readUInt32LE(locator + 4) !== 0 || buf.readUInt32LE(locator + 16) !== 1) unsafeArchive();
    boundary = buf.readBigUInt64LE(locator + 8);
    if (boundary + 56n > BigInt(locator)) unsafeArchive();
    const pos = Number(boundary);
    if (buf.readUInt32LE(pos) !== 0x06064b50 ||
        boundary + 12n + buf.readBigUInt64LE(pos + 4) !== BigInt(locator)) unsafeArchive();
    // ZIP64 repeats both disk numbers, both counts, directory size and offset.
    cursor = pos + 16;
    for (let i = 0; i < values.length; i++) {
      const value = i < 2 ? BigInt(buf.readUInt32LE(cursor)) : buf.readBigUInt64LE(cursor);
      cursor += i < 2 ? 4 : 8;
      if (values[i] !== null && values[i] !== value) unsafeArchive();
      values[i] = value;
    }
  }
  const [disk, startDisk, onDisk, count, size, offset] = values;
  if (disk || startDisk || onDisk !== count || !count || offset + size > boundary) unsafeArchive();
  return { count, offset, end: Number(offset + size) };
}

function entrySizes(buf, pos, extra, end) {
  // Only sentinel fields consume space in the ZIP64 extra, in APPNOTE order.
  const values = [24, 20, 42, 34].map((delta, i) => {
    const value = buf.readUIntLE(pos + delta, i === 3 ? 2 : 4);
    return value === (i === 3 ? 0xffff : 0xffffffff) ? null : BigInt(value);
  });
  while (values.includes(null)) {
    if (extra + 4 > end) unsafeArchive();
    const id = buf.readUInt16LE(extra);
    const next = extra + 4 + buf.readUInt16LE(extra + 2);
    if (next > end) unsafeArchive();
    extra += 4;
    if (id === 1) {
      for (let i = 0; i < values.length; i++) {
        if (values[i] !== null) continue;
        const width = i === 3 ? 4 : 8;
        if (extra + width > next) unsafeArchive();
        values[i] = width === 4 ? BigInt(buf.readUInt32LE(extra)) : buf.readBigUInt64LE(extra);
        extra += width;
      }
    }
    extra = next;
  }
  const [raw, compressed, local, disk] = values;
  if (disk) unsafeArchive();
  return { raw, compressed, local };
}

function checkLocal(buf, cdOffset, { local, compressed, raw }, method) {
  if (local + 30n > cdOffset) unsafeArchive();
  const pos = Number(local);
  const flags = buf.readUInt16LE(pos + 6);
  const localMethod = buf.readUInt16LE(pos + 8);
  if (buf.readUInt32LE(pos) !== 0x04034b50 || (flags & 0x0041) ||
      localMethod === 99 || localMethod !== method) unsafeArchive();
  const data = local + 30n + BigInt(buf.readUInt16LE(pos + 26) + buf.readUInt16LE(pos + 28));
  if (data + compressed > cdOffset) unsafeArchive();
  if (!(flags & 8)) {
    const storedCompressed = buf.readUInt32LE(pos + 18);
    const storedRaw = buf.readUInt32LE(pos + 22);
    if ((storedCompressed !== 0xffffffff && BigInt(storedCompressed) !== compressed) ||
        (storedRaw !== 0xffffffff && BigInt(storedRaw) !== raw)) unsafeArchive();
  }
  return Number(data);
}

export function validateXlsxArchive(input, limits = {}) {
  if (!(input instanceof Uint8Array) || input.byteLength < 22) unsafeArchive();
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.readUInt32LE(0) !== 0x04034b50) unsafeArchive();
  const config = { ...XLSX_ARCHIVE_LIMITS, ...limits };
  for (const key of Object.keys(XLSX_ARCHIVE_LIMITS)) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 0) unsafeArchive();
  }
  const max = BigInt(config.maxUncompressedBytes);
  const threshold = BigInt(config.ratioThresholdBytes);
  const ratio = BigInt(config.maxCompressionRatio);
  const { count, offset, end } = directory(buf);
  if (count > BigInt(config.maxEntries)) unsafeArchive();
  // Finish all metadata checks before inflating any payload.
  const entries = [];
  let pos = Number(offset), totalRaw = 0n, totalCompressed = 0n;
  for (let i = 0n; i < count; i++) {
    if (pos + 46 > end || buf.readUInt32LE(pos) !== 0x02014b50) unsafeArchive();
    const method = buf.readUInt16LE(pos + 10);
    if (buf.readUInt16LE(pos + 8) & 0x0041) unsafeArchive();
    if (method !== 0 && method !== 8) unsafeArchive();
    const extra = pos + 46 + buf.readUInt16LE(pos + 28);
    const extraEnd = extra + buf.readUInt16LE(pos + 30);
    const next = extraEnd + buf.readUInt16LE(pos + 32);
    if (next > end) unsafeArchive();
    const entry = entrySizes(buf, pos, extra, extraEnd);
    const dataStart = checkLocal(buf, offset, entry, method);
    const { raw, compressed } = entry;
    if (method === 0 && compressed !== raw) unsafeArchive();
    totalRaw += raw;
    totalCompressed += compressed;
    if (raw > max || totalRaw > max || (raw > threshold && raw > compressed * ratio)) unsafeArchive();
    entries.push({ method, dataStart, compressed, raw });
    pos = next;
  }
  if (pos !== end) unsafeArchive();
  // Cap overlapping ranges at physical length and exclude unreferenced padding.
  const effective = totalCompressed < BigInt(buf.length) ? totalCompressed : BigInt(buf.length);
  if (totalRaw > threshold && totalRaw > effective * ratio) unsafeArchive();

  // Verify actual output independently of the sizes supplied by both headers.
  const archiveRatioCap = effective * ratio > threshold ? effective * ratio : threshold;
  const archiveMaxRaw = archiveRatioCap < max ? archiveRatioCap : max;
  let actualTotalRaw = 0n;
  for (const entry of entries) {
    if (entry.method === 0) {
      actualTotalRaw += entry.compressed;
    } else {
      const remaining = archiveMaxRaw - actualTotalRaw;
      if (remaining < 0n) unsafeArchive();
      const entryRatioCap = entry.compressed * ratio > threshold ? entry.compressed * ratio : threshold;
      const entryLimit = remaining < entryRatioCap ? remaining : entryRatioCap;
      // zlib requires a positive limit even when only empty output is legal.
      const maxOutputLength = entryLimit > 0n ? Math.min(Number(entryLimit), bufferConstants.MAX_LENGTH) : 1;
      let inflated;
      try {
        inflated = inflateRawSync(buf.subarray(entry.dataStart, entry.dataStart + Number(entry.compressed)),
          { maxOutputLength });
      } catch {
        unsafeArchive();
      }
      const actualRaw = BigInt(inflated.length);
      if (actualRaw > entryLimit || actualRaw !== entry.raw || actualRaw > max ||
          (actualRaw > threshold && actualRaw > entry.compressed * ratio)) unsafeArchive();
      actualTotalRaw += actualRaw;
    }
    if (actualTotalRaw > max || actualTotalRaw > archiveMaxRaw) unsafeArchive();
  }
  if (actualTotalRaw > max || (actualTotalRaw > threshold && actualTotalRaw > effective * ratio)) unsafeArchive();
  return { entryCount: Number(count), totalCompressedBytes: Number(totalCompressed),
    totalUncompressedBytes: Number(actualTotalRaw) };
}

export async function readBuffer(buffer, options = {}) {
  validateXlsxArchive(buffer, options);
  const createWorkbook = options.createWorkbook ?? (() => new ExcelJS.Workbook());
  const workbook = createWorkbook();
  await workbook.xlsx.load(buffer);
  return workbook;
}

const roles = {
  voterKeyColumn: /^(?:(?:participant|voter|player|respondent|user)(?: id| key| identifier)?|id)$/i,
  nicknameColumn: /^(?:(?:participant|voter|player|quiz|user) )?(?:nick ?name|name|alias|game code|code)$/i,
  rawScoreColumn: /^(?:(?:quiz|total|raw|final) )*(?:score|points|total)(?: \(points\))?$/i,
  correctCountColumn: /^(?:(?:number of|no\.? of|#|total) )?correct(?: answers?| count| responses?| questions?)?$/i,
  questionColumns: /^(?:q(?:uestion)?|quiz(?: question)?)\s*#?\d+\b/i,
  nonQuizColumns: /word cloud|open[ -]?ended|multiple choice|warm[ -]?up|poll\b/i,
};

function diagnose(headers) {
  const matches = {};
  for (const [role, pattern] of Object.entries(roles)) {
    matches[role] = headers.filter(header => {
      const name = header.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\s-]+/g, ' ');
      return pattern.test(name) && (role !== 'questionColumns' || !roles.nonQuizColumns.test(name));
    });
  }
  return matches;
}

function describeSheet(sheet) {
  const rows = [];
  const headers = [];
  const duplicates = new Set();
  const seen = new Set();
  let headerRow = null;
  sheet.eachRow(row => {
    const values = [];
    row.eachCell((cell, index) => { values[index - 1] = cellToCleanString(cell); });
    if (!values.some(value => value.trim())) return;
    if (headerRow === null) {
      headerRow = row.number;
      for (const value of values) {
        const name = value?.trim() ?? '';
        headers.push(name);
        const canonical = name.toLowerCase();
        if (name && seen.has(canonical)) duplicates.add(name);
        seen.add(canonical);
      }
    } else {
      rows.push({ number: row.number, values, row });
    }
  });
  return {
    name: sheet.name, rowCount: sheet.rowCount, headerRow, headers,
    duplicateHeaders: [...duplicates], dataRowCount: rows.length, columns: diagnose(headers), rows,
  };
}

async function load(source) {
  const start = performance.now();
  const bytes = (Buffer.isBuffer(source) || source instanceof Uint8Array)
    ? source
    : await readFile(source);
  const workbook = await readBuffer(bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sheets = workbook.worksheets.map(describeSheet);
  return { sha256, parseMs: performance.now() - start, sheets };
}

function numericRisk(sheet, names) {
  return names.some(name => {
    const index = sheet.headers.indexOf(name);
    return index >= 0 && sheet.rows.some(({ row }) => {
      const value = valueOfCell(row.getCell(index + 1));
      return typeof value === 'number' && value >= 0 && value < 100000;
    });
  });
}

function summarize(sheet, redact) {
  const { rows, ...summary } = sheet;
  const { nicknameColumn, voterKeyColumn } = sheet.columns;
  const sampleRows = rows.slice(0, 3).map(({ values }) => sheet.headers.map((header, i) => {
    const value = values[i] ?? '';
    if (!redact || !value) return value;
    return nicknameColumn.includes(header) || voterKeyColumn.includes(header) ||
      !/^\d{1,8}$/.test(value) ? '***' : value;
  }));
  return { ...summary, sampleRows, numericLeadingZeroRisk: numericRisk(sheet, nicknameColumn) };
}

function mappedSheet(sheets, name) {
  const sheet = sheets.find(sheet => sheet.name === name);
  if (!sheet) throw failure('MISSING_SHEET', 'Missing worksheet: ' + name);
  if (sheet.duplicateHeaders.length) {
    throw failure('DUPLICATE_HEADER', `${name}: duplicate headers: ${sheet.duplicateHeaders.join(', ')}`);
  }
  return sheet;
}

function column(sheet, name) {
  const index = sheet.headers.indexOf(name);
  if (!name || index < 0) throw failure('MISSING_COLUMN', `${sheet.name}: missing column ${name}`);
  return row => row.values[index] ?? '';
}

function keyOf(sheet, row, key) {
  const value = key(row);
  if (!value.trim()) throw failure('EMPTY_KEY', `${sheet.name}: empty voter key at row ${row.number}`);
  return value;
}

function pairRows(score, answers, mapping) {
  const key = column(score, mapping.voterKeyColumn);
  if (!score.rows.length) throw failure('EMPTY_SHEET', score.name + ': no score rows');
  const seenScore = new Set();
  const otherRows = new Map();
  if (answers !== score) {
    const otherKey = column(answers, mapping.answersVoterKeyColumn ?? mapping.voterKeyColumn);
    for (const row of answers.rows) {
      const id = keyOf(answers, row, otherKey);
      if (otherRows.has(id)) throw failure('DUPLICATE_KEY', `${answers.name}: repeated voter key at row ${row.number}`);
      otherRows.set(id, row);
    }
  }
  const pairs = score.rows.map(row => {
    const voterKey = keyOf(score, row, key);
    if (seenScore.has(voterKey)) throw failure('DUPLICATE_KEY', `${score.name}: repeated voter key at row ${row.number}`);
    seenScore.add(voterKey);
    const answerRow = score === answers ? row : otherRows.get(voterKey);
    if (!answerRow) throw failure('JOIN_FAILED', `${score.name}: missing or reused voter key at row ${row.number}`);
    otherRows.delete(voterKey);
    return { row, answerRow, voterKey };
  });
  if (otherRows.size) throw failure('JOIN_FAILED', `${answers.name}: unmatched voter keys`);
  return pairs;
}

function suggest(score, answers) {
  const a = score.columns;
  const b = answers.columns;
  const voterKeyColumn = a.voterKeyColumn[0];
  const mapping = {
    scoreSheet: score.name, voterKeyColumn,
    nicknameColumn: a.nicknameColumn[0] ?? b.nicknameColumn[0],
    rawScoreColumn: a.rawScoreColumn[0],
  };
  if (score !== answers) {
    mapping.answersSheet = answers.name;
    if (voterKeyColumn !== b.voterKeyColumn[0]) mapping.answersVoterKeyColumn = b.voterKeyColumn[0];
  }
  const correctCount = a.correctCountColumn[0] ?? b.correctCountColumn[0];
  if (correctCount) mapping.correctCountColumn = correctCount;
  else {
    mapping.questionColumns = b.questionColumns.length ? b.questionColumns : a.questionColumns;
    mapping.answerKey = Object.fromEntries(mapping.questionColumns.map(name => [name, '']));
  }
  return mapping;
}

function detect(sheets) {
  const has = role => sheets.some(sheet => sheet.columns[role].length);
  const missing = [];
  if (!has('voterKeyColumn')) missing.push('stable voter key');
  if (!has('nicknameColumn')) missing.push('nickname');
  if (!has('rawScoreColumn')) missing.push('raw score');
  if (missing.length) return { verdict: 'NO_GO', warnings: ['Missing ' + missing.join(', ')], mappingTemplate: null };

  const candidates = [];
  const problems = new Set();
  const hasAnswerEvidence = has('correctCountColumn') || has('questionColumns');
  let needsMapping = false;
  let template = null;
  for (const score of sheets) {
    if (!score.columns.rawScoreColumn.length) continue;
    for (const answers of [score, ...sheets.filter(s => s !== score)]) {
      const mapping = suggest(score, answers);
      if (!mapping.nicknameColumn) continue;
      if (!mapping.correctCountColumn && !mapping.questionColumns.length && hasAnswerEvidence) continue;
      if (score !== answers && score.columns.nicknameColumn.length &&
          (score.columns.correctCountColumn.length || score.columns.questionColumns.length)) continue;
      template ??= mapping;
      if (!mapping.voterKeyColumn || !answers.columns.voterKeyColumn.length) {
        problems.add('Missing stable voter key on a required sheet');
        continue;
      }
      if (!mapping.correctCountColumn && !mapping.questionColumns.length) {
        problems.add('Missing correct count or identifiable Quiz answer columns');
        needsMapping = true;
        continue;
      }
      const ambiguous = [score, answers].some(s => s.duplicateHeaders.length ||
        Object.entries(s.columns).some(([role, names]) => role.endsWith('Column') && names.length > 1));
      if (ambiguous) {
        problems.add('Duplicate or ambiguous columns require review');
        needsMapping = true;
        continue;
      }
      try {
        const pairs = pairRows(score, answers, mapping);
        checkData(score, answers, mapping, pairs);
        candidates.push(mapping);
      } catch (error) {
        if (!error.code) throw error;
        problems.add(error.message);
      }
    }
  }
  if (candidates.length === 1) return { verdict: 'GO', warnings: [], mappingTemplate: candidates[0] };
  if (candidates.length > 1) {
    problems.add('Multiple possible Quiz mappings');
    needsMapping = true;
  }
  const warnings = [...problems];
  if (!warnings.length) warnings.push('Cannot locate nickname and score in joinable sheets');
  return { verdict: needsMapping ? 'NEEDS_MAPPING' : 'NO_GO', warnings, mappingTemplate: candidates[0] ?? template };
}

// A header-only export or an empty result column cannot establish a usable mapping.
function checkData(score, answers, mapping, pairs) {
  for (const name of [mapping.nicknameColumn, mapping.rawScoreColumn, mapping.correctCountColumn]) {
    if (!name) continue;
    const onScore = score.headers.includes(name);
    const get = column(onScore ? score : answers, name);
    if (!pairs.some(({ row, answerRow }) => get(onScore ? row : answerRow).trim())) {
      throw failure('EMPTY_COLUMN', 'No data in column ' + name);
    }
  }
}

export async function inspectMentiWorkbook(filePath, { redactSamples = true } = {}) {
  const data = await load(filePath);
  const result = detect(data.sheets);
  const sheets = data.sheets.map(sheet => summarize(sheet, redactSamples));
  for (const sheet of sheets) {
    if (sheet.numericLeadingZeroRisk) result.warnings.push(sheet.name + ': numericLeadingZeroRisk (short numeric code)');
    if (sheet.duplicateHeaders.length) result.warnings.push(sheet.name + ': duplicate headers: ' + sheet.duplicateHeaders.join(', '));
    if (sheet.columns.nonQuizColumns.length) result.warnings.push(sheet.name + ': exclude non-Quiz slides from scoring');
  }
  if (result.verdict === 'NO_GO') result.warnings.push('If unresolved, use the Menti native leaderboard before play.');
  return { sha256: data.sha256, parseMs: data.parseMs, sheets, ...result };
}

function integer(value) {
  const text = value.trim();
  return /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
}

function canonicalAnswer(value) {
  return String(value).trim().toLowerCase();
}

export async function extractQuizRows(filePath, { mapping, answerKey, questionCount } = {}) {
  const { sha256, parseMs, sheets } = await load(filePath);
  if (!mapping) {
    const result = detect(sheets);
    if (result.verdict !== 'GO') {
      const duplicate = sheets.find(s => s.duplicateHeaders.length);
      if (duplicate) mappedSheet(sheets, duplicate.name);
      throw failure(result.verdict, result.warnings.join('. '));
    }
    mapping = result.mappingTemplate;
  }
  const score = mappedSheet(sheets, mapping.scoreSheet);
  const answers = mapping.answersSheet ? mappedSheet(sheets, mapping.answersSheet) : score;
  const nickSheet = score.headers.includes(mapping.nicknameColumn) ? score : answers;
  const nickname = column(nickSheet, mapping.nicknameColumn);
  const points = column(score, mapping.rawScoreColumn);
  const warnings = [];
  if (numericRisk(nickSheet, [mapping.nicknameColumn])) warnings.push('numericLeadingZeroRisk: short numeric nickname');

  const correctSheet = score.headers.includes(mapping.correctCountColumn) ? score : answers;
  const correct = mapping.correctCountColumn && column(correctSheet, mapping.correctCountColumn);
  const questions = mapping.questionColumns ?? [];
  const key = answerKey ?? mapping.answerKey;
  if (!Array.isArray(questions) || new Set(questions).size !== questions.length) {
    throw failure('INVALID_QUESTIONS', 'questionColumns must be a list of distinct headers');
  }
  if (!correct && (!questions.length || questions.some(name =>
    !key || !Object.hasOwn(key, name) || typeof key[name] !== 'string' || !key[name].trim()))) {
    throw failure('MISSING_ANSWER_KEY', 'Provide correctCountColumn or questionColumns with a complete answerKey');
  }
  if (!correct && questionCount !== undefined && questions.length !== questionCount) {
    throw failure('QUESTION_COUNT_MISMATCH', `Expected ${questionCount} question columns, found ${questions.length}`);
  }
  const getters = questions.map(name => {
    const sheet = answers.headers.includes(name) ? answers : score;
    const get = column(sheet, name);
    return pair => get(sheet === score ? pair.row : pair.answerRow);
  });
  const pairs = pairRows(score, answers, mapping);
  checkData(score, answers, mapping, pairs);
  const entries = pairs.map(pair => {
    const { voterKey, row, answerRow } = pair;
    const responses = Object.fromEntries(questions.map((name, i) => [name, getters[i](pair)]));
    const correctCount = correct
      ? integer(correct(correctSheet === score ? row : answerRow))
      : questions.filter(name => canonicalAnswer(responses[name]) === canonicalAnswer(key[name])).length;
    const entry = {
      voterKey, rawCode: nickname(nickSheet === score ? row : answerRow),
      rawScore: integer(points(row)), correctCount, sourceRow: row.number,
    };
    if (questions.length) entry.answers = responses;
    return entry;
  });
  return {
    sha256, parseMs, entries, warnings,
    sheetsUsed: [...new Set([score.name, answers.name])],
    questionColumns: questions,
    usedCorrectCountColumn: Boolean(correct),
  };
}
