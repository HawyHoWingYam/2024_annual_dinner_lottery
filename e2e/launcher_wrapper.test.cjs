const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");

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

test("wrapper retains UTF-8 BOM, CRLF and locale-independent CIM queries", () => {
  const bytes = fs.readFileSync(wrapper);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const source = bytes.toString("utf8");
  assert.doesNotMatch(source, /\uFFFD|(?<!\r)\n|\r(?!\n)/);
  assert.match(source, /Get-CimInstance\s+-ClassName\s+Win32_Process/i);
  assert.doesNotMatch(source, /PerformanceCounterCategory|ID Process|Creating Process ID/i);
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
      [switch]$Rehearsal, [switch]$NoStudio, [switch]$NoBuild, [switch]$NoVoice,
      [switch]$Offline, [switch]$CheckOnly, [switch]$Rebuild, [string]$Inference,
      [string]$MirrorDir, [string]$DistDir, [string]$DataDir, [string]$CacheDir,
      [string]$VoicePython, [string]$VoiceEngine, [string]$Profiles,
      [string]$MeanvcModels, [string]$MeanvcAnchors, [string]$MeanvcSteps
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
  function run(args, status = 0, env = {}) {
    const { stdout } = powershell(["-File", path.basename(wrapper), ...args],
      { MOCK_EXIT: String(status), ...env }, status, app);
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
  const { bound, warnings } = run(["-Rehearsal", "-NoStudio", "-NoBuild", "-NoVoice",
    "-Offline", "-CheckOnly", "-RebuildFrontend", "-Inference", "cpu", "-LotteryPort", "19000",
    ...options(paths)], 7);
  assert.deepEqual(bound, { ...paths, LotteryPort: 19000, Inference: "cpu", Rebuild: true,
    Rehearsal: true, NoStudio: true, NoBuild: true, NoVoice: true, Offline: true, CheckOnly: true });
  assert.equal(warnings, "");
});

const minimal = { LotteryPort: 18888, NoVoice: true, NoStudio: true };
for (const ready of [true, false]) {
  for (const disabled of [true, false]) {
    test(`minimal forwarding with studio ready=${ready}, explicit NoStudio=${disabled}`, windows, t => {
      const { studio, run } = fixture(t, ready);
      const { bound, warnings } = run(["-NoVoice", "-Live2dPort", "5190", ...(disabled ? ["-NoStudio"] : [])]);
      assert.deepEqual(bound, ready && !disabled
        ? { LotteryPort: 18888, NoVoice: true, StudioDir: studio, StudioPort: 5190 } : minimal);
      if (!ready && !disabled) assert.match(warnings, /未找到可用相鄰 langcore-live2d-studio.*-NoStudio/);
      else assert.equal(warnings, "");
      assert.doesNotMatch(warnings, /-NoVoice/);
    });
  }
}

const voice = { VoiceEngine: "llvc", Profiles: "my profiles", MeanvcModels: "models",
  MeanvcAnchors: "anchors", MeanvcSteps: "12" };

test("NoVoice still rejects whitespace VoicePython", windows, t => {
  const { app } = fixture(t);
  const result = powershell(["-File", path.basename(wrapper), "-NoVoice", "-VoicePython", "   "], {}, 1, app);
  assert.match(result.stderr, /Empty path: VoicePython/);
});

test("broken Python drops voice options and warns only on automatic fallback", windows, t => {
  const { app, run } = fixture(t);
  fs.writeFileSync(path.join(app, "broken.exe"), "invalid");
  const args = ["-NoStudio", "-VoicePython", "broken.exe", ...options(voice)];
  const { bound, warnings } = run(args);
  assert.deepEqual(bound, minimal);
  assert.match(warnings, /-NoVoice/);
  assert.deepEqual(run(["-NoVoice", ...args]), { bound: minimal, warnings: "" });
});

test("llvc requires ONNX while rvc-cuda works with just three modules", windows, t => {
  const lookup = spawnSync("where.exe", ["python.exe"], { encoding: "utf8" });
  if (lookup.status !== 0) return t.skip("python.exe unavailable");
  const python = lookup.stdout.trim().split(/\r?\n/)[0];
  const { app, run } = fixture(t);
  const stubs = path.join(app, "stubs");
  fs.mkdirSync(stubs);
  for (const name of ["numpy", "soundfile", "websockets"]) {
    fs.writeFileSync(path.join(stubs, name + ".py"), "");
  }
  // Block any globally installed ONNX runtime during the three-module checks.
  fs.writeFileSync(path.join(stubs, "sitecustomize.py"), "import sys\nsys.modules['onnxruntime'] = None\n");
  const probe = params => run(["-NoStudio", "-VoicePython", python, ...options(params)], 0, { PYTHONPATH: stubs });
  const base = { LotteryPort: 18888, NoStudio: true, VoicePython: python };
  assert.deepEqual(probe({}).bound, minimal);
  const cuda = { VoiceEngine: "rvc-cuda", Profiles: "my profiles" };
  assert.deepEqual(probe(cuda), { bound: { ...base, ...cuda }, warnings: "" });
  fs.unlinkSync(path.join(stubs, "sitecustomize.py"));
  fs.writeFileSync(path.join(stubs, "onnxruntime.py"), "");
  assert.deepEqual(probe(voice), { bound: { ...base, ...voice }, warnings: "" });
  assert.deepEqual(probe({}).bound, base);
});

const helpers = parse + `
  foreach ($name in 'Get-ProbeProcessChildren', 'Stop-ProbeDescendants') {
    $definition = $ast.Find({
      param($node)
      $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $true)
    . ([scriptblock]::Create($definition.Extent.Text))
  }
`;

for (const live of [false, true]) {
  test(`probe cleanup with ${live ? "live Win32_Process" : "synthetic CIM rows and a PID cycle"}`, windows, async t => {
    const parent = spawn(process.execPath, ["-e", `
      const child = require("node:child_process").spawn(process.execPath,
        ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
      process.on("disconnect", () => { child.kill(); process.exit(); });
      process.send([process.pid, child.pid]);
    `], { stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
    t.after(async () => {
      if (parent.exitCode !== null || parent.signalCode) return;
      const exited = once(parent, "exit");
      parent.disconnect();
      await exited;
    });
    const [[parentId, childId]] = await once(parent, "message", { signal: AbortSignal.timeout(5000) });
    assert.equal(parentId, parent.pid);
    assert.ok(childId > 0);
    const mock = `
      function Get-CimInstance {
        [CmdletBinding()]
        param($ClassName, [string[]]$Property)
        [pscustomobject]@{ ProcessId = $null; ParentProcessId = $parent.Id }
        [pscustomobject]@{ ProcessId = $child.Id; ParentProcessId = $null }
        [pscustomobject]@{ ProcessId = 0; ParentProcessId = 0 }
        [pscustomobject]@{ ProcessId = $child.Id; ParentProcessId = $parent.Id }
      }
      $cycle = @{ $parent.Id = @($parent.Id) }
      Stop-ProbeDescendants $parent $cycle ([datetime]::Now)
      if ($parent.HasExited) { throw 'Cycle killed parent' }
    `;
    powershell(["-Command", helpers + `
      $parent = [System.Diagnostics.Process]::GetProcessById(${parentId})
      $child = [System.Diagnostics.Process]::GetProcessById(${childId})
      try {
        Start-Sleep -Milliseconds 200
        ${live ? "" : mock}
        $snapshot = [datetime]::Now
        $children = Get-ProbeProcessChildren
        if ($children[$parent.Id] -notcontains $child.Id) { throw 'Missing child' }
        ${live ? "" : "if ($children.Count -ne 1 -or $children[$parent.Id].Count -ne 1) { throw 'Invalid rows retained' }"}
        Stop-ProbeDescendants $parent $children $snapshot
        if (-not $child.WaitForExit(5000) -or $parent.HasExited) { throw 'Unexpected process lifetime' }
      } finally {
        $child.Dispose()
        $parent.Dispose()
      }
    `]);
  });
}
