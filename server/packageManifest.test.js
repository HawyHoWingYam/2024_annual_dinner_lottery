'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const raw = fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8');
const pkg = JSON.parse(raw);

function checkObject(value, field) {
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), field);
}

test('manifest is BOM-free UTF-8 JSON with required fields', () => {
    assert.ok(!raw.startsWith('\uFEFF'));
    assert.ok(!raw.includes('\uFFFD'), 'possible invalid UTF-8');
    checkObject(pkg, 'manifest');
    for (const field of ['name', 'version']) {
        assert.ok(typeof pkg[field] === 'string' && pkg[field].trim(), field);
    }
    for (const field of ['scripts', 'dependencies']) {
        checkObject(pkg[field], field);
        assert.ok(Object.keys(pkg[field]).length, field);
    }
});

test('Node range requires 22+ and supports 22, 24 and this runtime', () => {
    assert.equal(typeof pkg.engines?.node, 'string');
    const range = /^(>=|\^)\s*(\d+)(?:\.(\d+)\.(\d+))?$/.exec(pkg.engines.node.trim());
    assert.ok(range, 'expected a minimum or caret Node version');
    const [, operator, major, minor = '0', patch = '0'] = range;
    const minimum = [major, minor, patch].map(Number);
    assert.equal(minimum[0], 22, 'exclude older majors while retaining Node 22');
    assert.ok(minimum.every(Number.isSafeInteger));
    for (const version of ['24.0.0', process.versions.node]) {
        const parts = version.split('.').map(Number);
        const difference = parts.findIndex((part, i) => part !== minimum[i]);
        assert.ok(difference === -1 || parts[difference] > minimum[difference], version);
        if (operator === '^') assert.equal(parts[0], minimum[0], version);
    }
});

test('no install, publish, pack or uninstall hooks', () => {
    for (const hook of [
        'preinstall', 'install', 'postinstall', 'preprepare', 'prepare', 'postprepare',
        'prepublish', 'prepublishOnly', 'prepack', 'postpack',
        'preuninstall', 'uninstall', 'postuninstall',
    ]) {
        assert.ok(!Object.hasOwn(pkg.scripts, hook), hook);
    }
});

test('dependencies use registry versions only', () => {
    const version = /^(?:[~^]|[<>]=?|=)?(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){0,2}$/;
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        if (!Object.hasOwn(pkg, field)) continue;
        checkObject(pkg[field], field);
        for (const [name, spec] of Object.entries(pkg[field])) {
            assert.ok(typeof spec === 'string' && version.test(spec), field + '.' + name);
        }
    }
});

test('test script runs this file directly with only --test', () => {
    const script = pkg.scripts?.test;
    assert.equal(typeof script, 'string');
    const command = /^node[ \t]+(--test)[ \t]+(["']?)(\*\.test\.js)\2$/.exec(script);
    assert.ok(command, 'expected node --test followed only by the test glob');
    const flags = [command[1]];
    assert.deepEqual(flags, ['--test']);
    assert.ok(path.basename(__filename).endsWith(command[3].slice(1)));

    if (process.env.SERVER_PACKAGE_MANIFEST_SELF_CHECK !== '1') {
        const env = { ...process.env, SERVER_PACKAGE_MANIFEST_SELF_CHECK: '1' };
        // An inherited runner context can make Node skip nested test runs.
        delete env.NODE_TEST_CONTEXT;
        const res = spawnSync(process.execPath, [...flags, __filename], {
            cwd: __dirname, env, encoding: 'utf8', timeout: 10000,
        });
        assert.equal(res.error, undefined);
        assert.equal(res.status, 0, res.stderr || res.stdout);
    }
});

test('raw and decoded manifest contain no local paths or credentials', () => {
    const local = /[a-z]:\\|file:\/\/|\/(?:Users|home)\/|\\\\/i;
    const secret = /ghp_|github_pat_|glpat-|sk-|AKIA[0-9A-Z]{16}|BEGIN .*PRIVATE KEY|Bearer\s+|(?:password|secret|token)\s*[:=]/i;
    const registry = /_authToken|:\/\/[^/\s@]+:[^/\s@]+@/i;
    function scan(value) {
        if (typeof value === 'string') {
            assert.ok(!local.test(value), 'local path');
            assert.ok(!secret.test(value), 'possible secret');
            assert.ok(!registry.test(value), 'registry credentials');
        } else if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
                scan(key);
                scan(child);
            }
        }
    }
    scan(raw);
    scan(pkg);
});
