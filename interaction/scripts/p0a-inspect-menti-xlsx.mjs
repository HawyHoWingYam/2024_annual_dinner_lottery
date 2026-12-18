import { pathToFileURL } from 'node:url';
import { access, constants, stat, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { extractQuizRows, inspectMentiWorkbook } from '../src/scoring/mentiXlsx.js';
import { computeScore500, rankQuizEntries, validateScoringConfig } from '../src/scoring/scoreEngine.js';

export const help = `Usage: node scripts/p0a-inspect-menti-xlsx.mjs <xlsxPath> [options]
  --json                 Print the report as JSON
  --mapping <path.json>  Use a confirmed mappingTemplate
  --answer-key <path.json>  Map each Quiz header to its approved answer
  --questions <N>        Number of scored questions (default 6)
  --weight <W>           Speed weight, 0 to 50 in steps of 5 (default 15)
  --out <report.json>    Save the report as JSON
  --no-redact            Include unmasked samples and row-level score checks in JSON
  --dry-run              Validate inputs without parsing XLSX or writing a report
  --help                 Show this help
Exit: 0 GO, NEEDS_MAPPING, --help or --dry-run, 2 NO_GO, 1 argument, file or JSON error.
GO describes the workbook structure. Verify the session, answers and replay manually.`;

export async function readJsonObject(filePath, label) {
  if (filePath === undefined) return undefined;
  try {
    const data = JSON.parse((await readFile(filePath, 'utf8')).replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected JSON object');
    return data;
  } catch (error) {
    throw new Error(label + ' (' + filePath + '): ' + error.message);
  }
}

export function printReport(report) {
  console.log('Verdict:', report.verdict);
  console.log('SHA-256:', report.sha256);
  console.log('Parse time:', report.parseMs.toFixed(2), 'ms');
  console.log('Sheets & headers:');
  for (const sheet of report.sheets) {
    console.log(`  ${sheet.name} (${sheet.dataRowCount} rows, header ${sheet.headerRow ?? '-'}): ${sheet.headers.join(' | ')}`);
  }
  console.log('Warnings:', report.warnings.join('\n  ') || 'none');
  const checks = report.checks;
  console.log('Code/Score checks:', checks
    ? `Damm valid ${checks.validCodes}, invalid ${checks.invalidCodes}, duplicate codes ${checks.duplicateCodes} (${checks.duplicateRows} rows), out of range ${checks.outOfRangeScores}, below minimum ${checks.excludedZeroOrBelowMin}, qualified ${checks.qualified}`
    : 'pending');
  console.log('Next steps:', report.nextSteps);
}

export function parseCliOptions(argv = process.argv.slice(2)) {
  if (argv.includes('--help')) return { help: true };
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean' }, help: { type: 'boolean' }, json: { type: 'boolean' }, 'no-redact': { type: 'boolean' },
      mapping: { type: 'string' }, 'answer-key': { type: 'string' }, out: { type: 'string' },
      questions: { type: 'string' }, weight: { type: 'string' },
    },
  });
  if (values.help) return { help: true };
  if (positionals.length !== 1 || !positionals[0].trim()) {
    throw new Error('Expected exactly one <xlsxPath> argument. Run with --help for usage.');
  }
  const [path] = positionals;
  for (const name of ['out', 'mapping', 'answer-key']) {
    if (values[name] !== undefined && !values[name].trim()) throw new Error('--' + name + ' requires a path');
  }
  for (const name of ['questions', 'weight']) {
    if (values[name] !== undefined && !/^\d+$/.test(values[name])) {
      throw new Error('--' + name + ' must be a base-10 integer');
    }
  }
  if (values.out && [path, values.mapping, values['answer-key']].some(input =>
    input && resolve(input).toLowerCase() === resolve(values.out).toLowerCase())) {
    throw new Error('--out must differ from input files');
  }
  const config = validateScoringConfig({
    questionCount: Number(values.questions ?? 6), speedWeight: Number(values.weight ?? 15),
  });
  return { xlsxPath: path, config, out: values.out, mapping: values.mapping, answerKey: values['answer-key'],
    dryRun: !!values['dry-run'], json: !!values.json, noRedact: !!values['no-redact'] };
}

async function readInputs(options) {
  const mapping = await readJsonObject(options.mapping, '--mapping');
  const answerKey = await readJsonObject(options.answerKey, '--answer-key');
  return { mapping, answerKey };
}

export async function dryValidate(options) {
  const { xlsxPath, config } = options;
  await access(xlsxPath, constants.R_OK);
  if (!(await stat(xlsxPath)).isFile()) throw new Error('Expected a file: ' + xlsxPath);
  const { mapping, answerKey } = await readInputs(options);
  return { dryRun: true, ok: true, xlsxPath, outPath: options.out ?? null, config,
    hasMapping: Boolean(mapping), hasAnswerKey: Boolean(answerKey) };
}

export async function runInspection(options) {
  const { xlsxPath: path, config, noRedact } = options;
  const { mapping, answerKey } = await readInputs(options);
  const report = await inspectMentiWorkbook(path, { redactSamples: !noRedact });
  report.config = config;
  report.checks = null;
  if (config.crossoverWarning) report.warnings.push(config.crossoverWarning);

  if (mapping || report.verdict === 'GO') {
    try {
      const result = await extractQuizRows(path, { mapping, answerKey });
      if (report.sha256 !== result.sha256) throw new Error('Workbook changed during inspection');
      const { stats, ranked, quarantined } = rankQuizEntries(result.entries, config);
      // Check even rows quarantined earlier for code errors.
      const outOfRangeScores = result.entries.filter(({ correctCount, rawScore }) => {
        if (correctCount > config.questionCount) return true;
        try {
          computeScore500(correctCount, rawScore, config.speedWeight);
          return false;
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          return true;
        }
      }).length;
      report.checks = { ...stats, outOfRangeScores };
      if (noRedact) {
        report.rowChecks = [...ranked, ...quarantined]
          .sort((a, b) => a.sourceRow - b.sourceRow)
          .map(({ sourceRow, correctCount, rawScore, displayScore, reason }) =>
            ({ sourceRow, correctCount, rawScore, displayScore, reason: reason ?? 'OK' }));
      }
      report.sheetsUsed = result.sheetsUsed;
      if (mapping) {
        report.autoVerdict = report.verdict;
        report.autoWarnings = report.warnings;
        report.verdict = 'GO';
        report.warnings = config.crossoverWarning ? [config.crossoverWarning] : [];
      }
      report.warnings.push(...result.warnings);
      const columns = (mapping ?? report.mappingTemplate).questionColumns;
      if (columns?.length && columns.length !== config.questionCount) {
        report.warnings.push('Quiz column count differs from --questions. Verify the scored slides.');
      }
    } catch (error) {
      if (error.code !== 'MISSING_ANSWER_KEY') throw error;
      report.warnings.push(error.message + '. Supply --answer-key to run checks.');
    }
  }
  report.nextSteps = report.verdict === 'NO_GO'
    ? 'Use the Menti native leaderboard if unresolved before play.'
    : report.verdict === 'NEEDS_MAPPING'
      ? 'Review headers and mappingTemplate in --json, then rerun with --mapping.'
      : !report.checks ? 'Supply --answer-key and rerun.'
        : 'Verify session, voter keys, C and S manually. Replay before approving P0A. No roster checked.';
  return report;
}

async function main() {
  const values = parseCliOptions();
  if (values.help) return console.log(help);
  if (values.dryRun) {
    const summary = await dryValidate(values);
    return console.log(values.json ? JSON.stringify(summary) : 'P0A dry-run OK: ' + values.xlsxPath);
  }
  const report = await runInspection(values);
  const json = JSON.stringify(report, null, 2);
  if (values.out) await writeFile(values.out, json + '\n');
  if (values.json) console.log(json);
  else printReport(report);
  if (report.verdict === 'NO_GO') process.exitCode = 2;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase()) {
  main().catch(error => {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }));
    else console.error('P0A:', error.message);
    process.exitCode = 1;
  });
}
