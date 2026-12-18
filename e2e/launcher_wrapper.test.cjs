const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const wrapper = path.resolve(__dirname, "../start-with-aimc.ps1");
const windows = { skip: process.platform !== "win32" };

function powershell(args, env = {}, status = 0, cwd = __dirname) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", ...args], {
    cwd, encoding: "utf8", windowsHide: true, timeout: 30000,
    env: { ...process.env, WRAPPER: wrapper, ...env },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result;
}

const parse = `
  $ErrorActionPreference = 'Stop'
  if ($PSVersionTable.PSVersion.ToString(2) -ne '5.1') { throw 'Expected Windows PowerShell 5.1' }
  $tokens = $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:WRAPPER, [ref]$tokens, [ref]$errors)
  if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
`;

test("wrapper retains UTF-8 BOM and CRLF", () => {
  const bytes = fs.readFileSync(wrapper);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const source = bytes.toString("utf8");
  assert.doesNotMatch(source, /\uFFFD|(?<!\r)\n|\r(?!\n)/);
});

test("Windows PowerShell 5.1 parses the wrapper without errors", windows, () => {
  powershell(["-Command", parse]);
});

function fixture(t, ready = false) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "launcher wrapper "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "app");
  const studio = path.join(root, "langcore-live2d-studio");
  fs.mkdirSync(app);
  fs.copyFileSync(wrapper, path.join(app, path.basename(wrapper)));
  fs.writeFileSync(path.join(app, "start-show.ps1"), `
    [CmdletBinding()]
    param(
      [int]$LotteryPort, [int]$StudioPort, [string]$StudioDir,
      [switch]$Rehearsal, [switch]$NoStudio, [switch]$NoBuild, [switch]$NoOpen,
      [switch]$Offline, [switch]$CheckOnly, [switch]$Rebuild, [string]$Inference,
      [string]$MirrorDir, [string]$DistDir, [string]$DataDir, [string]$CacheDir
    )
    $bound = @{}
    foreach ($entry in $PSBoundParameters.GetEnumerator()) {
      $value = $entry.Value
      if ($value -is [switch]) { $value = $value.IsPresent }
      $bound[$entry.Key] = $value
    }
    ConvertTo-Json -InputObject $bound -Compress
    exit [int]$env:MOCK_EXIT
  `);
  if (ready) {
    for (const file of ["package.json", "config/vite.config.ts", "node_modules/vite/package.json"]) {
      const target = path.join(studio, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "{}");
    }
  }
  function run(args, status = 0) {
    const { stdout } = powershell(["-File", path.basename(wrapper), ...args],
      { MOCK_EXIT: String(status) }, status, app);
    const lines = stdout.trim().split(/\r?\n/);
    return { bound: JSON.parse(lines.pop()), warnings: lines.join("\n") };
  }
  return { app, studio, run };
}

function options(values) {
  return Object.entries(values).flatMap(([key, value]) => ["-" + key, value]);
}

test("forwards switches and spaced paths with trailing slashes and propagates exit 7", windows, t => {
  const { app, run } = fixture(t, true);
  const paths = {};
  for (const key of ["DistDir", "DataDir", "CacheDir", "MirrorDir"]) {
    paths[key] = path.join(app, key + " space") + "\\";
  }
  const { bound, warnings } = run(["-Rehearsal", "-NoStudio", "-NoBuild", "-NoOpen",
    "-Offline", "-CheckOnly", "-RebuildFrontend", "-Inference", "cpu", "-LotteryPort", "19000",
    ...options(paths)], 7);
  assert.deepEqual(bound, { ...paths, LotteryPort: 19000, Inference: "cpu", Rebuild: true,
    Rehearsal: true, NoStudio: true, NoBuild: true, NoOpen: true, Offline: true, CheckOnly: true });
  assert.equal(warnings, "");
});

const minimal = { LotteryPort: 18888, NoStudio: true };
for (const ready of [true, false]) {
  for (const disabled of [true, false]) {
    test(`minimal forwarding with studio ready=${ready}, explicit NoStudio=${disabled}`, windows, t => {
      const { studio, run } = fixture(t, ready);
      const { bound, warnings } = run(["-Live2dPort", "5190", ...(disabled ? ["-NoStudio"] : [])]);
      assert.deepEqual(bound, ready && !disabled
        ? { LotteryPort: 18888, StudioDir: studio, StudioPort: 5190 } : minimal);
      if (!ready && !disabled) assert.match(warnings, /未找到可用相鄰 langcore-live2d-studio.*-NoStudio/);
      else assert.equal(warnings, "");
    });
  }
}
