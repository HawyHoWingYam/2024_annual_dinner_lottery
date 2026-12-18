import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cloudDir = fileURLToPath(new URL('..', import.meta.url));

function decodeConfig(bytes) {
  // Preserve the BOM during decoding so it cannot silently disappear.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  assert.ok(!text.startsWith('\uFEFF'), 'Unexpected UTF-8 BOM');
  return text;
}

async function readConfig(name) {
  return decodeConfig(await readFile(join(cloudDir, name)));
}

function checkPublicText(text) {
  assert.doesNotMatch(text, /\b(?:account_id|zone_id|routes?|custom_domain|workers_dev|preview_urls|allowed_ws_origins)\b/i);
  assert.doesNotMatch(text, /secret|token|password|bearer|hmac|api_key|credential/i);
  assert.doesNotMatch(text, /\b[0-9a-f]{32}\b/i);
  assert.doesNotMatch(text, /[a-z][a-z0-9+.-]*:\/\/|[^\s@]+@[^\s@]+\.[^\s@]+/i);
  assert.doesNotMatch(text, /[a-z0-9-]+\.(?:com|net|org|io|dev|hk|cn|app|me|xyz|co|uk|jp|tw)\b/i);
  assert.doesNotMatch(text, /[a-z]:[\\/]|\/(?:Users|home|tmp)\//i);
}

// Accept the project's TOML subset: bare keys, quoted strings and string arrays.
// Unsupported syntax must fail instead of silently skipping settings.
function parseWrangler(text) {
  const sections = new Map();
  const root = Object.create(null);
  let table = root;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const header = trimmed.match(/^(\[{1,2})([\w.-]+)(\]{1,2})\s*(?:#.*)?$/);
    if (header) {
      const [, open, name, close] = header;
      assert.equal(open.length, close.length, 'Malformed table');
      assert.ok(!Object.hasOwn(root, name), 'Conflicting table');
      table = Object.create(null);
      if (open === '[[') {
        if (!sections.has(name)) sections.set(name, []);
        assert.ok(Array.isArray(sections.get(name)), 'Conflicting array table');
        sections.get(name).push(table);
      } else {
        assert.ok(!sections.has(name), 'Duplicate table');
        sections.set(name, table);
      }
      continue;
    }
    const assignment = trimmed.match(/^([\w-]+)\s*=\s*("(?:[^"\\]|\\.)*"|\[.*\])\s*(?:#.*)?$/);
    assert.ok(assignment, 'Unsupported TOML assignment');
    const [, key, literal] = assignment;
    assert.ok(!Object.hasOwn(table, key), 'Duplicate key');
    const value = JSON.parse(literal);
    for (const item of Array.isArray(value) ? value : [value]) {
      assert.equal(typeof item, 'string');
      checkPublicText(item);
    }
    table[key] = value;
  }
  return { root, sections };
}

function validateWranglerToml(rawText) {
  assert.ok(!rawText.startsWith('\uFEFF'), 'Unexpected UTF-8 BOM');
  checkPublicText(rawText);
  const { root, sections } = parseWrangler(rawText);
  assert.equal(root.main, 'src/worker.js');
  const bindings = sections.get('durable_objects.bindings');
  assert.ok(Array.isArray(bindings) && bindings.length === 1, 'Expected exactly one Durable Object binding');
  assert.equal(bindings[0].name, 'RACE_ROOM');
  assert.equal(bindings[0].class_name, 'RaceRoom');

  const migrations = sections.get('migrations');
  assert.ok(Array.isArray(migrations), 'Missing migrations');
  for (const migration of migrations) {
    assert.match(migration.tag, /^v\d+$/);
    assert.ok(!Object.hasOwn(migration, 'new_classes'), 'Non-SQLite migration');
  }
  assert.ok(migrations.some(({ new_sqlite_classes: classes }) =>
    Array.isArray(classes) && classes.includes('RaceRoom')), 'Missing RaceRoom SQLite migration');

  const assets = sections.get('assets');
  assert.equal(assets?.directory, './public');
  assert.equal(assets.binding, 'ASSETS');
  const vars = sections.get('vars');
  assert.deepEqual(Object.keys(vars ?? {}), ['ROOM_NAME']);
  assert.equal(typeof vars.ROOM_NAME, 'string');
  assert.deepEqual([...sections.keys()].sort(), ['assets', 'durable_objects.bindings', 'migrations', 'vars']);
  return root;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateCloudPackageJson(pkg) {
  assert.ok(isObject(pkg));
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(typeof pkg.engines?.node, 'string');
  assert.ok(pkg.engines.node.trim());
  assert.ok(isObject(pkg.scripts));
  // An exact allowlist also excludes every npm pre/post and lifecycle hook.
  assert.deepEqual(Object.keys(pkg.scripts).sort(), ['deploy', 'dev', 'test'], 'Unexpected scripts');
  for (const script of Object.values(pkg.scripts)) {
    assert.equal(typeof script, 'string');
    assert.doesNotMatch(script, /\b(?:curl|wget|powershell|pwsh|bash|sh|cmd)\b|https?:\/\//i);
  }
  assert.match(pkg.scripts.test, /readdirSync\(['"]test['"]/);
  assert.match(pkg.scripts.test, /endsWith\(['"]\.test\.mjs['"]\)/);
  if (pkg.dependencies !== undefined) assert.deepEqual(pkg.dependencies, {});
  assert.ok(isObject(pkg.devDependencies));
  // Restrict development tools to registry release versions and caret/tilde ranges.
  const release = /^[~^]?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
  for (const spec of Object.values(pkg.devDependencies)) {
    assert.match(spec, release, 'Expected a registry semver range');
  }
}

test('config decoding rejects malformed UTF-8 and BOMs', () => {
  assert.throws(() => decodeConfig(Uint8Array.of(0xc3, 0x28)), TypeError);
  assert.throws(() => decodeConfig(Uint8Array.of(0xef, 0xbb, 0xbf)), /BOM/);
});

test('Wrangler bindings match the deployed worker and public assets', async () => {
  const { main } = validateWranglerToml(await readConfig('wrangler.toml'));
  for (const path of [main, 'public/index.html', 'public/_headers']) {
    assert.ok((await stat(join(cloudDir, path))).isFile(), path);
  }
  const worker = await readFile(join(cloudDir, main), 'utf8');
  assert.match(worker, /export\s*\{\s*RaceRoom\s*\}/);
  for (const binding of ['RACE_ROOM', 'ASSETS', 'ROOM_NAME']) {
    assert.match(worker, new RegExp('\\benv\\.' + binding + '\\b'));
  }
});

test('Wrangler rejects private settings, duplicate keys and broken bindings', async () => {
  const clean = await readConfig('wrangler.toml');
  validateWranglerToml(clean);
  for (const setting of [
    'account_id = "0123456789abcdef0123456789abcdef"',
    'zone_id = "fedcba9876543210fedcba9876543210"',
    'id = "0123456789abcdef0123456789abcdef"',
    'route = "race.example.com/*"',
    'host = "https://race.workers.dev"',
    'host = "race.pages.dev"',
    'contact = "admin@example.invalid"',
    'path = "/tmp/config"',
    'path = "C:/config"',
  ]) {
    assert.throws(() => validateWranglerToml(setting + '\n' + clean), assert.AssertionError, setting);
  }
  const change = (pattern, replacement, reason) => {
    const fixture = clean.replace(pattern, replacement);
    assert.notEqual(fixture, clean);
    assert.throws(() => validateWranglerToml(fixture), reason);
  };
  change('[vars]', '[vars]\nPLAYER_HMAC_SECRET = "dev-secret"', /secret/i);
  change(/^ROOM_NAME\s*=.*$/m, 'ROOM_NAME = "host.example.com"', /example\.com/);
  change('[vars]', '[vars]\nROOM_NAME = "duplicate"', /Duplicate key/);
  change(/\[\[durable_objects\.bindings\]\][^\[]*/, '', /exactly one Durable Object/);
  change('[[durable_objects.bindings]]', '[[durable_objects.bindings]]\nname = "OTHER"\n$&', /exactly one Durable Object/);
  change(/^new_sqlite_classes\s*=.*$/m, '', /Missing RaceRoom SQLite/);
  change('new_sqlite_classes', 'new_classes', /Non-SQLite/);
});

test('cloud package permits only public tooling and expected scripts', async () => {
  const pkg = JSON.parse(await readConfig('package.json'));
  validateCloudPackageJson(pkg);
  for (const hook of ['postinstall', 'prepare', 'preinstall', 'pretest']) {
    const scripts = { ...pkg.scripts, [hook]: 'node -v' };
    assert.throws(() => validateCloudPackageJson({ ...pkg, scripts }), /Unexpected scripts/);
  }
  for (const spec of ['file:../tool', 'https://example.invalid/tool', 'git+ssh://example.invalid/tool', './tool']) {
    const devDependencies = { ...pkg.devDependencies, tool: spec };
    assert.throws(() => validateCloudPackageJson({ ...pkg, devDependencies }), /registry semver/);
  }
  assert.throws(() => validateCloudPackageJson({ ...pkg, dependencies: { tool: '1.0.0' } }));
});

test('cloud test script discovers regular test files and propagates failures', async (t) => {
  const pkg = JSON.parse(await readConfig('package.json'));
  validateCloudPackageJson(pkg);
  const self = 'wranglerConfig.test.mjs';
  assert.equal(fileURLToPath(import.meta.url), join(cloudDir, 'test', self));
  assert.ok((await stat(fileURLToPath(import.meta.url))).isFile());

  const root = await mkdtemp(join(tmpdir(), 'cloud-discovery-'));
  t.after(async () => {
    t.mock.reset();
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'cloud');
  const local = join(cwd, 'test');
  await mkdir(join(root, 'test'));
  await mkdir(join(local, 'nested.test.mjs'), { recursive: true });
  const fixture = (name) => "import test from 'node:test'; test('" + name + "', () => {});";
  await writeFile(join(root, 'test', 'raceCore.test.mjs'), fixture('ran core fixture'));
  await writeFile(join(local, 'alpha.test.mjs'), fixture('ran alpha fixture'));
  await writeFile(join(local, self), fixture('ran wrangler fixture'));
  const trap = "throw new Error('unexpected discovery');";
  await writeFile(join(local, 'helper.mjs'), trap);
  await writeFile(join(local, 'nested.test.mjs', 'trap.test.mjs'), trap);

  // Run the exact inline program without a shell or the parent test context.
  const command = pkg.scripts.test.match(/^node -e "([^"]+)"$/);
  assert.ok(command, 'Expected a single inline Node command');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  function run() {
    const result = spawnSync(process.execPath, ['-e', command[1]], {
      cwd, env, encoding: 'utf8', timeout: 15000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, output: result.stdout + result.stderr };
  }
  const pass = run();
  assert.equal(pass.status, 0, pass.output);
  assert.match(pass.output, /ran core fixture/);
  assert.match(pass.output, /ran alpha fixture/);
  assert.match(pass.output, /ran wrangler fixture/);
  assert.doesNotMatch(pass.output, /unexpected discovery|helper\.mjs|nested\.test\.mjs/);

  await writeFile(join(local, 'fail.test.mjs'), "throw new Error('intentional fixture failure');");
  const fail = run();
  assert.notEqual(fail.status, 0, fail.output);
  assert.match(fail.output, /intentional fixture failure/);
});
