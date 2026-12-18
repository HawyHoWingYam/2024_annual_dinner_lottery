import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, constants } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { validateXlsxArchive, readBuffer, inspectMentiWorkbook, extractQuizRows } from '../src/scoring/mentiXlsx.js';
import { createDownloadsWatcher, safeWatchDir } from '../server/downloadsWatcher.mjs';
import { createStore } from '../server/store.mjs';
import { createQuizService } from '../server/quizService.mjs';

const MiB = 1024 * 1024;
const unsafe = { code: 'XLSX_UNSAFE_ARCHIVE', status: 422 };
const invalidDir = { code: 'WATCH_DIR_INVALID', status: 400 };

// Only headers are meaningful. Never allocate the advertised inflated payload.
function zip(entries = [{}], { zip64 = false, overlap = false, padding = 0, comment = 0 } = {}) {
  const chunks = [], headers = [];
  let offset = 0;
  for (const [index, { raw = 1, compressed = 1, method = 8, flags = 0 }] of entries.entries()) {
    const name = Buffer.from(String(index));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed, 18);
    local.writeUInt32LE(raw, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(compressed, 20);
    header.writeUInt32LE(raw, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(overlap ? 0 : offset, 42);
    const extra = Buffer.alloc(zip64 ? 28 : 0);
    if (zip64) {
      header.fill(255, 20, 28);
      header.fill(255, 42);
      header.writeUInt16LE(extra.length, 30);
      extra.writeUInt16LE(1);
      extra.writeUInt16LE(24, 2);
      [raw, compressed, offset].forEach((v, i) => extra.writeBigUInt64LE(BigInt(v), 4 + i * 8));
    }
    headers.push(header, name, extra);
    if (!overlap || !index) {
      chunks.push(local, name, Buffer.alloc(compressed));
      offset += 30 + name.length + compressed;
    }
  }
  const cd = Buffer.concat(headers);
  offset += padding;
  chunks.push(Buffer.alloc(padding), cd);
  const end = Buffer.alloc(22 + comment);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(comment, 20);
  if (zip64) {
    end.fill(255, 4, 20);
    const record = Buffer.alloc(56), locator = Buffer.alloc(20);
    record.writeUInt32LE(0x06064b50);
    record.writeBigUInt64LE(44n, 4);
    [entries.length, entries.length, cd.length, offset].forEach((v, i) =>
      record.writeBigUInt64LE(BigInt(v), 24 + i * 8));
    locator.writeUInt32LE(0x07064b50);
    locator.writeBigUInt64LE(BigInt(offset + cd.length), 8);
    locator.writeUInt32LE(1, 16);
    chunks.push(record, locator);
  } else {
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(offset, 16);
  }
  return Buffer.concat([...chunks, end]);
}

async function rejected(bytes, limits = {}) {
  let calls = 0;
  await assert.rejects(readBuffer(bytes, { ...limits, createWorkbook() { calls++; } }), unsafe);
  assert.equal(calls, 0);
}

test('reject malformed archives before constructing a workbook', async () => {
  for (const bytes of [null, 'xlsx', new ArrayBuffer(32), Buffer.alloc(32), Buffer.alloc(21),
    zip().subarray(0, -1), zip([{ method: 0, raw: 2 }])]) await rejected(bytes);
  // Corrupt signatures, local sizes/lengths, central offset, count, disk and comment.
  for (const index of [0, 18, 22, 26, 28, 32, 32 + 42, -22, -18, -14, -10, -6, -2]) {
    const bytes = zip();
    bytes[index < 0 ? bytes.length + index : index] ^= 2;
    await rejected(bytes);
  }
  const descriptor = zip([{ flags: 8 }]);
  descriptor.fill(0, 18, 26);
  assert.equal(validateXlsxArchive(descriptor).entryCount, 1);
  const bytes = zip(undefined, { comment: 65535 });
  const view = new Uint8Array(bytes.length + 20).subarray(10, -10);
  view.set(bytes);
  assert.deepEqual(validateXlsxArchive(view), { entryCount: 1, totalCompressedBytes: 1, totalUncompressedBytes: 1 });
});

test('ZIP64 locator, record, extra field and 64-bit bounds', async () => {
  const valid = zip(undefined, { zip64: true });
  assert.equal(validateXlsxArchive(valid).entryCount, 1);
  for (const index of [79, 81, -98, -94, -82, -42, -34, -26]) {
    const bytes = Buffer.from(valid);
    bytes[index < 0 ? bytes.length + index : index] ^= 1;
    await rejected(bytes);
  }
  valid.writeBigUInt64LE(2n ** 63n, 99);
  await rejected(valid);
});

test('entry count and inflated byte limits apply before ExcelJS', async () => {
  for (const zip64 of [false, true]) {
    const bytes = zip([{ raw: 64 * MiB + 1, compressed: MiB }], { zip64 });
    await rejected(bytes);
    assert.equal(validateXlsxArchive(bytes, { maxUncompressedBytes: 65 * MiB }).entryCount, 1);
  }
  await rejected(zip(Array(2).fill({ raw: 33 * MiB, compressed: MiB })));
  await rejected(zip(Array(501).fill({})));
  assert.equal(validateXlsxArchive(zip(Array(500).fill({}))).entryCount, 500);
  await rejected(zip(), { maxEntries: 0 });
});

test('ratio checks cover individual entries, aggregate, overlap and padding', async () => {
  const tiny = { raw: 3 * MiB, compressed: 100 };
  assert.equal(validateXlsxArchive(zip([tiny])).entryCount, 1);
  await rejected(zip([tiny, tiny]));
  await rejected(zip([tiny, tiny], { padding: MiB }));
  const shared = Array(2).fill({ raw: 3 * MiB, compressed: 40000 });
  assert.equal(validateXlsxArchive(zip(shared)).entryCount, 2);
  await rejected(zip(shared, { overlap: true }));
  await rejected(zip([{ raw: 6 * MiB }, { raw: MiB, compressed: MiB }]));
  await rejected(zip([{ raw: 6 * MiB, compressed: 0 }]));
});

test('encryption rejected independently in central and local headers', async () => {
  for (const [field, value] of [[6, 1], [6, 64], [8, 99]]) {
    for (const offset of [field, 32 + field + 2]) {
      const bytes = zip();
      bytes.writeUInt16LE(value, offset);
      await rejected(bytes);
    }
  }
});

async function temporary(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'xlsx-security-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('quiz import translates unsafe archive and removes saved copy', async t => {
  const dir = await temporary(t);
  const store = createStore(dir);
  await store.ready;
  const quiz = createQuizService({ store });
  await assert.rejects(quiz.importXlsx({ buffer: zip([{ raw: 65 * MiB }]) }),
    { code: 'QUIZ_XLSX_INVALID', status: 422, reason: unsafe.code });
  assert.deepEqual(await readdir(path.join(dir, 'imports')), []);
});

async function workbook(rows = 1, multi = false) {
  const book = new ExcelJS.Workbook();
  const scores = book.addWorksheet('Scores');
  scores.addRow(['Voter ID', 'Nickname', 'Score', 'Correct answers']);
  for (let i = 0; i < rows; i++) scores.addRow(['id-' + i, String(100000 + i), 120, 2]);
  if (multi) book.addWorksheet('Summary').addRow(['Participants', rows]);
  return book.xlsx.writeBuffer();
}

for (const [rows, multi] of [[1, false], [2, true], [700, false]]) {
  test('ExcelJS Mentimeter export with ' + rows + ' participants', async () => {
    const bytes = await workbook(rows, multi);
    assert.ok(validateXlsxArchive(bytes).entryCount > 0);
    assert.equal((await readBuffer(bytes)).worksheets.length, multi ? 2 : 1);
    assert.equal((await inspectMentiWorkbook(bytes)).verdict, 'GO');
    assert.equal((await extractQuizRows(bytes)).entries.length, rows);
  });
}

test('reject UNC, device and malformed paths before watching', async () => {
  const watcher = createDownloadsWatcher({});
  for (const input of [null, 1, '', '  ', 'bad\0path', '//server/share/dir',
    String.raw`\\server\share\dir`, String.raw`\\?\C:\temp`, String.raw`\\.\C:\temp`, String.raw`  \\server\share\dir`]) {
    assert.throws(() => safeWatchDir(input), invalidDir);
    await assert.rejects(watcher.start(input), invalidDir);
  }
});

test('real directory links rejected, linked entries ignored, regular workbook read once', async t => {
  const root = await temporary(t);
  const dir = path.join(root, 'downloads'), target = path.join(root, 'target');
  await mkdir(dir);
  await mkdir(target);
  const link = path.join(dir, 'evil.xlsx');
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const bytes = await workbook();
  const other = path.join(target, 'outside.xlsx');
  await writeFile(other, 'outside');
  try { await symlink(other, path.join(dir, 'file.xlsx'), 'file'); }
  catch (err) { if (err.code !== 'EPERM') throw err; }
  await writeFile(path.join(dir, 'scores.xlsx'), bytes);
  const seen = [];
  const watcher = createDownloadsWatcher({ settleMs: 0, onFileReady: file => seen.push(file) });
  try {
    await assert.rejects(watcher.start(link), invalidDir);
    assert.equal((await watcher.start(dir)).lastError, null);
    await watcher.scanNow();
    assert.deepEqual(seen.map(f => f.fileName), ['scores.xlsx']);
    assert.deepEqual(seen[0].buffer, bytes);
  } finally { await watcher.stop(); }
});

test('oversized file fails before settle delay', async t => {
  const dir = await temporary(t);
  await writeFile(path.join(dir, 'large.xlsx'), '12345');
  let calls = 0;
  const watcher = createDownloadsWatcher({ maxFileBytes: 4, settleMs: 60000, onFileReady: () => calls++ });
  try {
    assert.equal((await watcher.start(dir)).lastError, 'BODY_TOO_LARGE');
    assert.equal(calls, 0);
  } finally { await watcher.stop(); }
});

const regular = { isFile: () => true, isSymbolicLink: () => false,
  dev: 1n, ino: 2n ** 60n, size: 2n, mtimeNs: 123n };

for (const [scenario, changes] of Object.entries({
  oversized: { handle: { size: 5n }, error: 'BODY_TOO_LARGE' },
  replacement: { handle: { ino: regular.ino + 1n } },
  device: { handle: { dev: 2n } },
  directory: { handle: { isFile: () => false } },
  symlink: { link: { isSymbolicLink: () => true } },
  relinked: { link: { ino: regular.ino + 1n } },
  modified: { handle: { mtimeNs: 124n } },
  duringRead: { after: { mtimeNs: 124n }, reads: 1 },
  noFollow: { loop: true, error: 'UNSAFE_LINK' },
  swappedDirectory: { swapped: true, error: 'WATCH_DIR_INVALID' },
})) {
  test('watcher race - ' + scenario, async t => {
    const dir = await temporary(t);
    let reads = 0, closes = 0, imports = 0, stats = 0, links = 0, opens = 0;
    const fsOps = {
      lstatSync,
      watch() { return { on() {}, close() {} }; },
      async readdir() { return [{ ...regular, name: 'results.xlsx' }]; },
      async lstat(file, options) {
        if (!options) return { isDirectory: () => true, isSymbolicLink: () => !!changes.swapped };
        assert.equal(options.bigint, true);
        return links++ ? { ...regular, ...changes.link } : regular;
      },
      async open(file, flags) {
        opens++;
        assert.equal(flags, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        if (changes.loop) throw Object.assign(new Error(), { code: 'ELOOP' });
        return {
          async stat(options) {
            assert.equal(options.bigint, true);
            return { ...regular, ...(stats++ ? changes.after : changes.handle) };
          },
          async readFile() { reads++; return Buffer.from('ok'); },
          async close() { closes++; },
        };
      },
    };
    const watcher = createDownloadsWatcher({ fsOps, settleMs: 0, pollIntervalMs: 60000,
      maxFileBytes: 4, onFileReady: () => imports++ });
    try {
      assert.equal((await watcher.start(dir)).lastError, changes.error ?? null);
      assert.equal(opens, changes.swapped ? 0 : 1);
      assert.equal(closes, changes.loop || changes.swapped ? 0 : 1);
      assert.equal(reads, changes.reads ?? 0);
      assert.equal(imports, 0);
    } finally { await watcher.stop(); }
  });
}
