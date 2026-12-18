const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const windows = { skip: process.platform !== "win32" };
const script = path.resolve(__dirname, "../scripts/show-day-preflight.ps1");
const manifest = path.resolve(__dirname, "../interaction/audio/manifest.json");
const clips = JSON.parse(fs.readFileSync(manifest, "utf8"));
const ps = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];

test("preflight is pure ASCII without BOM", () => {
  const bytes = fs.readFileSync(script);
  assert.ok(bytes.length);
  assert.equal(bytes.findIndex(b => b > 127), -1);
});

test("real audio manifest contains 13 safe basenames", () => {
  assert.ok(Array.isArray(clips));
  assert.equal(clips.length, 13);
  for (const clip of clips) assert.match(clip.basename, /^[a-z0-9_]+$/);
});

function powershell(args, env, expected) {
  const result = spawnSync("powershell.exe", [...ps, ...args], {
    encoding: "utf8", windowsHide: true, timeout: 60000, env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stderr + result.stdout.slice(0, 2200));
  assert.equal(result.stderr, "");
  return result.stdout.trim();
}

test("Windows PowerShell 5.1 AST has zero parse errors", windows, () => {
  const output = powershell(["-Command", [
    "$tokens=$errors=$null",
    "$null=[System.Management.Automation.Language.Parser]::ParseFile($env:AST_PATH,[ref]$tokens,[ref]$errors)",
    "$PSVersionTable.PSVersion.ToString(2)", "$errors.Count", "$errors",
  ].join("; ")], { AST_PATH: script }, 0);
  assert.deepEqual(output.split(/\r?\n/), ["5.1", "0"]);
});

function snapshot(dir) {
  const stat = fs.lstatSync(dir, { bigint: true });
  if (stat.isSymbolicLink()) return [stat.mtimeNs, fs.readlinkSync(dir)];
  const content = stat.isDirectory()
    ? fs.readdirSync(dir).sort().map(name => [name, snapshot(path.join(dir, name))])
    : fs.readFileSync(dir);
  return [stat.mtimeNs, content];
}

function fixture(t, count = 13) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "show day & test "));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(base, "repo");
  const data = path.join(base, "repo interaction");
  const write = (name, text) => fs.writeFileSync(path.resolve(root, name), text);
  for (const name of ["server/scripts", "server/data", "server/cache", "product/dist",
    "scripts", "interaction/audio", "../repo interaction/audio"]) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
  }
  fs.copyFileSync(manifest, path.join(root, "interaction/audio/manifest.json"));
  for (const clip of clips.slice(0, count)) write(path.join(data, "audio", clip.basename + ".wav"), "wave");
  write(path.join(data, "secrets.json"), "PRIVATE-DO-NOT-REPORT");
  write("server/cache/state.json", "{}");
  write("server/data/test.csv", "example");
  const gpu = path.join(base, "nvidia-smi.cmd");
  write(gpu, "@echo off\r\necho NVIDIA GeForce RTX 5060 Ti, 576.02, 16303, 15200\r\n");
  const env = {
    SHOW_PREFLIGHT_REPO_ROOT: root, SHOW_PREFLIGHT_NODE: process.execPath,
    SHOW_PREFLIGHT_FREE_GB: "20", SHOW_PREFLIGHT_NVIDIA_SMI: gpu,
    INTERACTION_DATA_DIR: data, EXPECT_DIST: path.join(root, "product/dist"),
    EXPECT_MIC: "",
    LAUNCH: '{"event":"check"}', LAUNCH_CODE: "0", EXPECT_INFERENCE: "auto",
    BRIDGE: JSON.stringify({ event: "check", ready: true, warnings: [], issues: [],
      audio: { sampleRateMismatch: false } }, null, 2),
    BRIDGE_CODE: "0",
    BACKUP: JSON.stringify({ initial: false, awardsPresent: true, awardsCount: 4,
      audit: "matched", mirror: "matched", recoveryReady: true }, null, 2),
    RECOVERY: JSON.stringify({ primary: "valid", backup: "valid", audit: "matched",
      cacheLocked: false, canRestore: false }, null, 2),
  };
  write("start-show.ps1", [
    "param([switch]$Offline,[switch]$CheckOnly,$Inference,$DistDir,$DataDir,$CacheDir,",
    "[switch]$NoStudio,[switch]$NoVoice,$VoiceEngine,$VoicePython,$Profiles,$StudioDir,$MirrorDir)",
    "if (!$Offline -or !$CheckOnly -or $Inference -ne $env:EXPECT_INFERENCE -or $DistDir -ne $env:EXPECT_DIST) {exit 9}",
    "if ($DataDir -ne (Join-Path $PSScriptRoot 'server\\data') -or $CacheDir -ne (Join-Path $PSScriptRoot 'server\\cache')) {exit 8}",
    "if ($Inference -eq 'cpu' -and (!$NoStudio -or !$NoVoice -or $Profiles -ne 'a & b' -or $VoiceEngine -ne 'test' -or $VoicePython -ne 'python' -or $StudioDir -ne 'studio' -or $MirrorDir -ne 'mirror')) {exit 7}",
    "'{\"event\":\"starting\"}'",
    "$env:LAUNCH", "exit ([int]$env:LAUNCH_CODE)",
  ].join("\n"));
  write("scripts/start-xiaomi-bridge.ps1", [
    "param([switch]$CheckOnly,[switch]$WithMic,$Serial)",
    "if (!$CheckOnly -or ($env:EXPECT_MIC -and (!$WithMic -or $Serial -ne 'device & 1'))) {exit 9}",
    "$env:BRIDGE", "exit ([int]$env:BRIDGE_CODE)",
  ].join("\n"));
  for (const [file, flag, key] of [["eventBackup.cjs", "status", "BACKUP"], ["recover-lottery.js", "--status", "RECOVERY"]]) {
    write("server/scripts/" + file, [
      "const path = require('node:path');",
      "const dir = name => path.resolve(__dirname, '..', name);",
      "require('node:assert/strict').deepEqual(process.argv.slice(2), [" + JSON.stringify(flag) +
        ", '--data', dir('data'), '--cache', dir('cache')]);",
      "console.log(process.env." + key + ");",
    ].join("\n"));
  }
  function run(args, code = 0) {
    const before = snapshot(base);
    const output = powershell(["-File", script, ...args], env, code);
    assert.deepEqual(snapshot(base), before);
    assert.doesNotMatch(output, /PRIVATE-DO-NOT-REPORT/);
    return output;
  }
  function json(args = [], code = 0) {
    const report = JSON.parse(run(["-Format", "json", ...args], code));
    assert.equal(report.event, "show-day-preflight");
    assert.equal(report.readOnly, true);
    assert.equal(report.ready, code === 0);
    assert.equal(Object.keys(report.checks).length, 6);
    assert.match(report.markdown, /^[\x00-\x7f]+$/);
    if (code) {
      assert.equal(report.verdict, "NO-GO");
      assert.ok(report.blockers.length);
      assert.match(report.markdown, /## Blockers/);
    }
    return report;
  }
  return { root, data, write, env, run, json };
}

test("GO in all formats, six checks and no filesystem mutations", windows, t => {
  const f = fixture(t);
  const r = f.json(["-CheckOnly", "-IncludeXiaomi"]);
  assert.equal(r.verdict, "GO");
  assert.deepEqual(r.counts, { pass: 6, warn: 0, fail: 0, skip: 0 });
  for (const c of Object.values(r.checks)) {
    assert.equal(c.status, "PASS");
    assert.equal(c.ok, true);
    assert.deepEqual(c.errors, []);
    assert.deepEqual(c.warnings, []);
  }
  const d = r.checks.interaction.details;
  assert.equal(d.presentCount, 13);
  assert.equal(d.dataDir.hasSecrets, true);
  assert.deepEqual(d.presentClips, { dataDir: 13, bundled: 0 });
  assert.deepEqual(r.checks.system.details.gpu.gpus, [{ name: "NVIDIA GeForce RTX 5060 Ti",
    driverVersion: "576.02", memoryTotalMb: 16303, memoryFreeMb: 15200 }]);
  const md = f.run(["-Format", "markdown", "-IncludeXiaomi"]);
  assert.match(md, /^# Show-Day Preflight: GO\r?\n/);
  assert.ok(md.includes("| Check | Status | Summary |"));
  assert.ok(!md.includes("```"));
  const both = f.run(["-IncludeXiaomi"]);
  assert.ok(both.includes("| Check | Status | Summary |"));
  const fenced = JSON.parse(both.match(/```json\s+([\s\S]+?)\s+```$/)[1]);
  assert.equal(fenced.verdict, "GO");
  assert.ok(!("markdown" in fenced));
});

test("warnings accumulate and skipped Xiaomi never runs", windows, t => {
  const f = fixture(t, 2);
  f.write("scripts/start-xiaomi-bridge.ps1", "Set-Content (Join-Path $PSScriptRoot 'unexpected') 'called'\nexit 1");
  f.env.SHOW_PREFLIGHT_NVIDIA_SMI = "__NONE__";
  f.env.BACKUP = '{"recoveryReady":false,"mirror":"stale"}';
  f.env.LAUNCH = '{"event":"check","eventData":{"auditMatches":false,"missingAwardVideoCount":1}}';
  const r = f.json();
  assert.equal(r.verdict, "GO-WITH-WARNINGS");
  assert.deepEqual(r.counts, { pass: 1, warn: 4, fail: 0, skip: 1 });
  assert.equal(r.checks.xiaomi.status, "SKIP");
  assert.equal(r.checks.interaction.details.missingClips.length, 11);
  for (const re of [/audit mismatch/i, /missing award videos/i, /backup recovery/i, /missing interaction clips/i, /nvidia-smi/i]) {
    assert.match(r.warnings.join("\n"), re);
  }
  assert.match(r.markdown, /## Warnings/);
});

test("Xiaomi mic warning and launcher options survive Win32 quoting", windows, t => {
  const f = fixture(t);
  f.env.EXPECT_MIC = "1";
  f.env.EXPECT_INFERENCE = "cpu";
  f.env.EXPECT_DIST += "\\";
  f.env.BRIDGE = '{"ready":true,"audio":{"sampleRateMismatch":true},"warnings":["VB-Cable sample rate mismatch"]}';
  const r = f.json(["-IncludeXiaomi", "-XiaomiWithMic", "-XiaomiSerial", "device & 1",
    "-Inference", "cpu", "-DistDir", f.env.EXPECT_DIST, "-NoVoice", "-NoStudio",
    "-VoiceEngine", "test", "-VoicePython", "python", "-Profiles", "a & b",
    "-StudioDir", "studio", "-MirrorDir", "mirror"]);
  assert.equal(r.verdict, "GO-WITH-WARNINGS");
  assert.equal(r.checks.xiaomi.status, "WARN");
  assert.match(r.warnings.join("\n"), /VB-Cable/);
});

for (const [name, check, setup] of [
  ["launcher error", "launcher", f => {
    f.env.LAUNCH = '{"event":"error","reason":"Missing front-end"}';
    f.env.LAUNCH_CODE = "1";
  }],
  ["lost primary", "recovery", f => { f.env.RECOVERY = '{"primary":"missing","backup":"valid"}'; }],
  ["low disk", "system", f => {
    f.env.SHOW_PREFLIGHT_FREE_GB = "0.5";
    return ["-MinFreeDiskGb", "2"];
  }],
  ["bridge error", "xiaomi", f => {
    f.env.BRIDGE = '{"ready":false}';
    f.env.BRIDGE_CODE = "1";
    return ["-IncludeXiaomi"];
  }],
  ["data inside repository", "interaction", f => ["-InteractionDataDir", path.join(f.root, "interaction")]],
  ["wrong manifest count", "interaction", f => {
    f.write("interaction/audio/manifest.json", JSON.stringify(clips.slice(0, 5)));
  }],
  ["corrupt manifest", "interaction", f => { f.write("interaction/audio/manifest.json", "[bad"); }],
]) {
  test("NO-GO: " + name, windows, t => {
    const f = fixture(t);
    const r = f.json(setup(f) || [], 1);
    assert.equal(r.checks[check].status, "FAIL");
    assert.equal(r.checks[check].ok, false);
    assert.equal(r.counts.fail, 1);
  });
}

test("initial state, empty file fallback and data audio precedence", windows, t => {
  const f = fixture(t);
  f.env.BACKUP = '{"initial":true,"recoveryReady":false}';
  f.env.RECOVERY = '{"primary":"missing","backup":"missing","audit":"missing"}';
  f.write(path.join(f.data, "audio", clips[0].basename + ".wav"), "");
  for (const clip of clips.slice(0, 2)) f.write("interaction/audio/" + clip.basename + ".mp3", "audio");
  const r = f.json();
  assert.equal(r.verdict, "GO");
  assert.deepEqual(r.checks.interaction.details.presentClips, { dataDir: 12, bundled: 1 });
});

test("independent failures survive invalid JSON, unexpected event and junction", windows, t => {
  const f = fixture(t);
  const link = path.join(f.data, "../linked");
  fs.symlinkSync(f.data, link, "junction");
  f.env.LAUNCH = '{"event":"other"}';
  f.env.BACKUP = "bad";
  f.env.RECOVERY = '{"primary":"dataset-mismatch"}';
  f.env.BRIDGE = '{"ready":false}';
  const r = f.json(["-IncludeXiaomi", "-InteractionDataDir", link], 1);
  assert.equal(r.counts.fail, 5);
  assert.match(r.checks.interaction.summary, /reparse/i);
});

test("missing external data, launcher coverage and recovery warnings remain nonfatal", windows, t => {
  const f = fixture(t);
  f.env.LAUNCH = JSON.stringify({
    event: "check", voice: { cudaProbeOk: false }, disk: { lowSpace: true },
    eventData: { auditPending: true, backupMatches: false,
      packs: { rolesCoverage: { allReady: false }, edgeCoverage: { allReady: false } } },
  });
  f.env.RECOVERY = '{"primary":"valid","backup":"invalid","cacheLocked":true,"audit":"mismatch"}';
  f.env.SHOW_PREFLIGHT_NVIDIA_SMI = path.join(f.data, "absent.exe");
  const r = f.json(["-InteractionDataDir", path.join(f.data, "../absent")]);
  assert.equal(r.verdict, "GO-WITH-WARNINGS");
  assert.equal(r.checks.launcher.warnings.length, 6);
  assert.equal(r.checks.recovery.warnings.length, 3);
  assert.equal(r.checks.system.status, "WARN");
  assert.equal(r.checks.interaction.status, "WARN");
  assert.equal(r.checks.interaction.details.dataDir.exists, false);
});
