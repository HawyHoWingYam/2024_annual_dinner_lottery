import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { URL } from 'node:url';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('interaction is a private ES module package', () => {
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.private, true);
});

test('the Node minimum supports unflagged node:sqlite', () => {
  const range = pkg.engines?.node;
  assert.equal(range, '>=22.13.0');
  const match = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(range);
  assert.ok(match, 'expected a single >=major.minor.patch constraint');
  const [, major, minor] = match.map(Number);
  assert.ok(major > 22 || (major === 22 && minor >= 13));
});

test('scripts is a plain object with start and test commands', () => {
  assert.equal(Object.getPrototypeOf(pkg.scripts), Object.prototype);
  for (const name of ['start', 'test']) {
    assert.match(pkg.scripts[name], /\S/, 'missing command for ' + name);
  }
});

test('scripts contains no install, packaging, publish or uninstall hooks', () => {
  const hooks = [
    'preinstall', 'install', 'postinstall',
    'prepare', 'preprepare', 'postprepare',
    'prepack', 'postpack',
    'prepublish', 'prepublishOnly', 'publish', 'postpublish',
    'preuninstall', 'uninstall', 'postuninstall',
  ];
  assert.deepEqual(hooks.filter(name => Object.hasOwn(pkg.scripts, name)), []);
});
