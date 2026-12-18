"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const winOnly = { skip: process.platform !== "win32" };
const script = path.resolve(__dirname, "../scripts/start-xiaomi-bridge.ps1");
const serial = "MOCKSERIAL01";
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^XIAOMI_BRIDGE_/i.test(k)));

function powershell(env, args) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args],
    { env, encoding: "utf8", windowsHide: true, timeout: 90000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function check(env, ...args) {
  const result = powershell(env, ["-File", script, "-CheckOnly", ...args]);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.event, "check");
  assert.equal(report.readOnly, true);
  assert.equal(report.platform, "win32");
  assert.equal(typeof report.ready, "boolean");
  assert.equal(result.status, report.ready ? 0 : 1);
  for (const list of [report.adb.devices, report.cameras.entries,
    report.obsInstructions, report.issues]) assert.ok(Array.isArray(list));
  assert.deepEqual(Object.keys(report.plannedCommands), ["camera", "obs"]);
  assert.match(report.obsInstructions.join(" "), /Xiaomi-13U-Cam/);
  if (report.ready) {
    assert.deepEqual(report.issues, []);
    for (const value of [report.tools.adb.found, report.tools.scrcpy.found, report.adb.commandOk,
      report.adb.selectedDevice.authorized, report.cameras.checked, report.cameras.commandOk,
      report.cameras.facingAvailable]) assert.equal(value, true);
    if (!args.includes("-NoObsLaunch")) {
      assert.equal(report.tools.obs.found, true);
      assert.equal(report.tools.obs.virtualCamDllFound, true);
    }
  } else assert.ok(report.issues.length);
  return report;
}

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "xiaomi bridge "));
  t.after(() => {
    assert.equal(fs.realpathSync.native(dir), dir);
    assert.equal(path.dirname(dir), parent);
    fs.rmSync(dir, { recursive: true, maxRetries: 5 });
  });
  const log = path.join(dir, "calls.jsonl");
  const env = {
    ...clean, BRIDGE_NODE: process.execPath, BRIDGE_LOG: log,
    XIAOMI_BRIDGE_OBS_VCAM_DLL: path.join(dir, "module.dll"),
    MOCK_DEVICES: serial + " device product:ishtar model:Xiaomi device:ishtar transport_id:1",
  };
  fs.writeFileSync(env.XIAOMI_BRIDGE_OBS_VCAM_DLL, "");
  for (const [key, tool] of [["ADB", "adb"], ["SCRCPY", "scrcpy"], ["OBS", "obs64"]]) {
    const file = path.join(dir, tool + ".cmd");
    env["XIAOMI_BRIDGE_" + key + "_PATH"] = file;
    fs.writeFileSync(file, '@echo off\r\n"%BRIDGE_NODE%" "%~dp0mock.cjs" ' + tool + ' %*\r\n');
  }
  function mock() {
    const [tool, ...argv] = process.argv.slice(2);
    const { BRIDGE_LOG, MOCK_DEVICES, ADB } = process.env;
    require("node:fs").appendFileSync(BRIDGE_LOG,
      JSON.stringify({ tool, cwd: process.cwd(), argv, ADB }) + "\n");
    if (tool === "adb") {
      console.log("List of devices attached\n* daemon started successfully\n" + MOCK_DEVICES);
    } else if (argv.includes("--version")) {
      console.log("\nscrcpy 5.0.1 <https://github.com/Genymobile/scrcpy>\n    SDL: 3.4.18 / 3.4.18");
    } else if (argv.includes("--list-cameras")) {
      console.error("INFO: --camera-id=1 (front, 3264x2448, fps={10, 15, 24, 30}, zoom-range=[1, 10])");
    }
  }
  fs.writeFileSync(path.join(dir, "mock.cjs"), "(" + mock.toString() + ")();");
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  function launch(...args) {
    for (const key of ["ADB", "SCRCPY", "OBS"]) {
      const file = env["XIAOMI_BRIDGE_" + key + "_PATH"];
      assert.equal(path.dirname(file), dir);
      assert.equal(path.extname(file), ".cmd");
    }
    return powershell(env, ["-File", script, ...args]);
  }
  return { dir, env, launch, calls };
}

test("Windows PowerShell 5.1 parses ASCII launcher and all parameters", winOnly, () => {
  const bytes = fs.readFileSync(script);
  assert.ok(bytes.every(b => b < 128));
  assert.doesNotMatch(bytes.toString(), /&&|\|\||\?\?|ConvertFrom-Json.*-AsHashtable|ForEach-Object.*-Parallel/i);
  const result = powershell({ ...clean, SCRIPT_PATH: script }, ["-Command", [
    "$tokens=$null; $errors=$null",
    "$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:SCRIPT_PATH,[ref]$tokens,[ref]$errors)",
    "if ($errors.Count) { $errors; exit 1 }",
    "$PSVersionTable.PSVersion.ToString()",
    "$ast.ParamBlock.Parameters.Name.VariablePath.UserPath",
  ].join("\n")]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [version, ...names] = result.stdout.trim().split(/\r?\n/);
  assert.match(version, /^5\.1\./);
  assert.deepEqual(names, ["Serial", "CameraFacing", "Resolution", "Fps", "NoObsLaunch", "CheckOnly"]);
});

test("Start-BridgeProcess rejects quotes and line breaks before batch launch", winOnly, t => {
  const { dir } = fixture(t);
  const helper = path.join(dir, "bridge-process.ps1");
  const result = powershell({ ...clean, SCRIPT_PATH: script, HELPER_PATH: helper }, ["-Command", [
    "$ErrorActionPreference = 'Stop'",
    "$tokens=$null; $errors=$null",
    "$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:SCRIPT_PATH,[ref]$tokens,[ref]$errors)",
    "$fn = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Start-BridgeProcess' }, $true)",
    // Replace the launch call with a failure so a regression cannot run cmd.exe.
    "$source = $fn.Extent.Text.Replace('return [System.Diagnostics.Process]::Start($info)', \"throw 'Unexpected process launch'\")",
    "if ($source -eq $fn.Extent.Text) { throw 'Launch call changed' }",
    "Set-Content -LiteralPath $env:HELPER_PATH -Value $source -Encoding ASCII",
    ". $env:HELPER_PATH",
    "foreach ($ext in '.cmd', '.bat') {",
    "  foreach ($char in [char]34, [char]13, [char]10) {",
    "    try { Start-BridgeProcess ('bad' + $char + 'tool' + $ext) @() @{} }",
    "    catch { $_.Exception.Message; continue }",
    "    throw 'Invalid path accepted'",
    "  }",
    "}",
  ].join("\n")]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const messages = result.stdout.trim().split(/\r?\n/);
  assert.equal(messages.length, 6);
  for (const message of messages) assert.match(message, /Invalid batch tool path/i);
});

test("rejects invalid input before discovery", winOnly, t => {
  const { env } = fixture(t);
  for (const args of [["-CameraFacing", "invalid"], ["-Resolution", "bad"], ["-Resolution", "0x720"],
    ["-Fps", "0"], ["-Fps", "500"], ["-Serial", "MOCKSERIAL01;whoami"]]) {
    const result = powershell(env, ["-File", script, "-CheckOnly", ...args]);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.equal(result.stdout, "");
    assert.ok(result.stderr);
  }
  assert.ok(!fs.existsSync(env.BRIDGE_LOG));
});

test("check parses stderr cameras and plans camera and OBS without launching", winOnly, t => {
  const { env, calls } = fixture(t);
  const r = check(env);
  assert.equal(r.ready, true, r.issues.join(" "));
  assert.equal(r.adb.selectionStatus, "auto-selected");
  assert.equal(r.adb.selectedDevice.transportId, "1");
  assert.equal(r.tools.scrcpy.version, "scrcpy 5.0.1");
  assert.equal(r.tools.scrcpy.sdlVersion, "3.4.18");
  assert.deepEqual(r.cameras.entries, [{ id: "1", facing: "front", maxSize: "3264x2448", fps: [10, 15, 24, 30] }]);
  assert.ok(r.plannedCommands.camera.args.includes("--no-audio"));
  assert.deepEqual(calls().map(c => c.argv), [["devices", "-l"], ["--version"], ["-s", serial, "--list-cameras"]]);
  assert.equal(calls()[2].ADB, env.XIAOMI_BRIDGE_ADB_PATH);
  assert.equal(check(env, "-CameraFacing", "back").ready, false);
});

test("missing device omits serial tokens and uses the configured canvas", winOnly, t => {
  const { env } = fixture(t);
  env.MOCK_DEVICES = "";
  const r = check(env, "-Resolution", "1920x1080");
  assert.equal(r.adb.selectionStatus, "none");
  assert.equal(r.ready, false);
  assert.match(r.obsInstructions.join(" "), /canvas to 1920x1080/);
  const { args } = r.plannedCommands.camera;
  assert.ok(!args.includes(null));
  assert.ok(!args.includes("-s"));
});

test("unauthorized device blocks enumeration and launch", winOnly, t => {
  const { env, calls, launch } = fixture(t);
  env.MOCK_DEVICES = serial + " unauthorized";
  const r = check(env);
  assert.equal(r.ready, false);
  assert.equal(r.adb.selectedDevice.authorized, false);
  assert.equal(r.cameras.checked, false);
  const result = launch();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /authorize/i);
  assert.ok(calls().every(c => c.tool === "adb" || c.argv[0] === "--version"));
});

test("multiple devices require an exact serial", winOnly, t => {
  const { env } = fixture(t);
  env.MOCK_DEVICES += "\nother device";
  const r = check(env);
  assert.equal(r.ready, false);
  assert.equal(r.adb.selectionStatus, "ambiguous");
  assert.equal(check(env, "-Serial", "absent").adb.selectionStatus, "not-found");
  const selected = check(env, "-Serial", serial);
  assert.equal(selected.ready, true);
  assert.equal(selected.adb.selectionStatus, "explicit");
  assert.equal(selected.config.serialSelected, serial);
});

test("missing scrcpy blocks camera launch", winOnly, t => {
  const { env, dir } = fixture(t);
  assert.equal(check(env).ready, true);
  env.XIAOMI_BRIDGE_SCRCPY_PATH = path.join(dir, "missing.exe");
  const missing = check(env);
  assert.equal(missing.ready, false);
  assert.equal(missing.tools.scrcpy.found, false);
});

for (const withObs of [true, false]) {
  test(withObs ? "camera launch sets OBS cwd" : "camera alone skips OBS", winOnly, async t => {
    const { env, calls, launch, dir } = fixture(t);
    const result = withObs ? launch("-Serial", serial) : launch("-NoObsLaunch");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Window Capture.*Xiaomi-13U-Cam/);
    assert.match(result.stdout, /Start Virtual Camera/);
    const count = withObs ? 2 : 1;
    assert.equal(result.stdout.match(/Started .*PID/g)?.length, count);
    for (let i = 0; i < 100 && calls().length < 3 + count; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const children = calls().slice(3);
    assert.equal(children.length, count);
    const camera = children.find(c => c.argv.includes("--video-source=camera"));
    assert.equal(camera.tool, "scrcpy");
    assert.equal(camera.ADB, env.XIAOMI_BRIDGE_ADB_PATH);
    assert.deepEqual(camera.argv, ["-s", serial, "--video-source=camera", "--camera-facing=front",
      "--camera-size=1280x720", "--camera-fps=30", "--no-audio", "--window-title=Xiaomi-13U-Cam"]);
    const obs = children.find(c => c.tool === "obs64");
    if (withObs) {
      assert.equal(obs.cwd, dir);
    } else {
      assert.equal(obs, undefined);
    }
  });
}

test("live read-only camera preflight", winOnly, () => {
  check(clean);
});
