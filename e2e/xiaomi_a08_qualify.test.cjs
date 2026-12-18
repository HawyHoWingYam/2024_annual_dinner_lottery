'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const windowsOnly = { skip: process.platform !== 'win32' };
const script = path.resolve(__dirname, '../scripts/qualify-xiaomi-a08.ps1');
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^XIAOMI_BRIDGE_/i.test(k)));
const serial = 'MOCKSERIAL01';
const cable = 'CABLE Input (VB-Audio Virtual Cable)';
const soak = ['-SoakSeconds','2','-SampleIntervalSeconds','1'];
function powershell(args, env = clean) {
  const p = spawnSync('powershell.exe', ['-NoProfile','-ExecutionPolicy','Bypass', ...args],
    { env, encoding: 'utf8', windowsHide: true, timeout: 90000 });
  assert.ifError(p.error);
  return p;
}
function run(args, env) {
  return powershell(['-File', script, ...args], env);
}
function parse(p, expected) {
  assert.equal(p.stderr, '');
  const r = JSON.parse(p.stdout);
  assert.equal(p.status, r.qualified ? 0 : 1);
  if (expected !== undefined) assert.equal(p.status, expected, JSON.stringify(r.issues));
  for (const key of ['checks','warnings','issues']) assert.ok(Array.isArray(r[key]));
  return r;
}
function check(r, id, status) {
  const c = r.checks.find(c => c.id === id);
  assert.equal(c?.status, status, JSON.stringify(c));
  return c;
}

test('Windows PowerShell 5.1 ASCII and syntax guards', () => {
  const bytes = fs.readFileSync(script);
  assert.ok(bytes.every(b => b < 128));
  assert.doesNotMatch(bytes.toString(), /&&|\|\||\?\?|\s\?\s|ConvertFrom-Json.*-AsHashtable|ForEach-Object.*-Parallel/i);
});

test('Windows PowerShell 5.1 AST and parameter contract', windowsOnly, () => {
  const p = powershell(['-Command', [
    '$e=$t=$null',
    '$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:A08_SCRIPT,[ref]$t,[ref]$e)',
    'if ($e.Count) { $e; exit 1 }',
    '$ast.ParamBlock.Parameters.Name.VariablePath.UserPath -join ","'
  ].join('; ')], {...clean, A08_SCRIPT:script});
  assert.equal(p.status, 0, p.stderr + p.stdout);
  assert.equal(p.stdout.trim(), 'Serial,Resolution,Fps,MaxTempC,MinBatteryPct,SoakSeconds,SampleIntervalSeconds,AudioDevice,OutputFormat,JsonOut,MarkdownOut,CheckOnly');
});

test('Start-ProbeProcess rejects unsafe batch paths and arguments before launch', windowsOnly, () => {
  const p = powershell(['-Command', `
    $ErrorActionPreference = 'Stop'
    $e = $t = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:A08_SCRIPT, [ref]$t, [ref]$e)
    if ($e.Count) { throw $e[0] }
    $fn = $ast.Find({
      param($node)
      $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Start-ProbeProcess'
    }, $true)
    # Fail safely even if validation regresses.
    $source = $fn.Extent.Text.Replace('[System.Diagnostics.Process]::Start($info)', '$(throw "Unexpected process launch.")')
    . ([scriptblock]::Create($source))
    function Assert-Rejected($file, $token, $expected) {
      try { Start-ProbeProcess $file @($token) @{} }
      catch {
        if ($_.Exception.Message -cne $expected) { throw }
        return
      }
      throw "Expected $expected for $file and $token"
    }
    foreach ($ext in '.cmd', '.bat') {
      foreach ($bad in [char]34, [char]13, [char]10) {
        Assert-Rejected ("bad" + $bad + "tool" + $ext) 'version' 'Invalid tool path.'
      }
      Assert-Rejected ("tool" + $ext) 'bad arg' 'Invalid tool argument.'
    }
  `], {...clean, A08_SCRIPT:script});
  assert.equal(p.status, 0, p.stderr + p.stdout);
});

// Executed only by temporary batch shims. Each devices call advances the sample.
function mock() {
  const fs = require('node:fs');
  const [tool, ...args] = process.argv.slice(2);
  const { LOG, CASE, ADB, XIAOMI_BRIDGE_ADB_PATH } = process.env;
  const cfg = JSON.parse(CASE);
  const cmd = args.join(' ');
  fs.appendFileSync(LOG, tool + ' ' + cmd + '\n');
  const i = fs.readFileSync(LOG,'utf8').split('adb devices -l').length - 2;
  if (tool === 'scrcpy') {
    if (ADB !== XIAOMI_BRIDGE_ADB_PATH) process.exit(2);
    if (cmd === '--version') return console.log('scrcpy 5.0.1\n SDL: 3.2.0');
    if (!cmd.endsWith('--list-cameras --list-camera-sizes')) process.exit(3);
    console.error('INFO: --camera-id=0 (back, 4000x3000, fps={15, 30}, zoom-range=[1, 10])');
    console.error('    - 1920x1080');
    if (!cfg.noBackSize) console.error('    - 1280x720');
    console.error('  High speed capture (--camera-high-speed):\n    - 1280x720 (fps={120})');
    if (!cfg.noFront) console.error(' --camera-id=1 (front, 3264x2448, fps={15, 30})\n    - 1280x720');
  } else if (cmd === 'devices -l') {
    console.log('List of devices attached\n' + (cfg.offline === i ? '' : cfg.devices ?? 'MOCKSERIAL01 device'));
  } else if (cmd.includes('getprop')) {
    console.log({'ro.product.manufacturer':'Xiaomi','ro.product.model':'13 Ultra','ro.build.version.release':'14','sys.usb.config':'mtp,adb'}[args.at(-1)]);
  } else if (cmd.endsWith('dumpsys usb')) {
    console.log('connected=true\nconfigured=' + (cfg.drop !== i) + '\nkernel_state=CONFIGURED\nhost_connected=false');
  } else if (cmd.endsWith('dumpsys battery')) {
    if (cfg.unreadable) return;
    console.log(['AC powered: false','USB powered: ' + !cfg.unpowered,'Wireless powered: false',
      'Max charging current: 500000','Max charging voltage: 5000000','status: 2',
      'health: ' + (cfg.health ?? 2),'level: ' + (cfg.level ?? 64),'scale: 100','voltage: 4020',
      'temperature: ' + (cfg.temps?.[i] ?? 279),'technology: Li-ion'].join('\n  '));
  } else process.exit(4);
}
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'a08 mock '));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file = name => path.join(dir,name);
  fs.writeFileSync(file('mock.cjs'), '(' + mock.toString() + ')();');
  for (const name of ['adb','scrcpy']) {
    fs.writeFileSync(file(name+'.cmd'), '@echo off\r\n"%A08_NODE%" "%~dp0mock.cjs" '+name+' %*\r\n');
  }
  for (const name of ['obs64.exe','obs-virtualcam-module64.dll']) fs.writeFileSync(file(name),'');
  const env = {
    ...clean, LOG:file('calls'), CASE:JSON.stringify(options), A08_NODE:process.execPath,
    XIAOMI_BRIDGE_ADB_PATH:file('adb.cmd'), XIAOMI_BRIDGE_SCRCPY_PATH:file('scrcpy.cmd'),
    XIAOMI_BRIDGE_OBS_PATH:file('obs64.exe'), XIAOMI_BRIDGE_OBS_VCAM_DLL:file('obs-virtualcam-module64.dll'),
    XIAOMI_BRIDGE_OBS_VCAM_REGISTERED:'true', XIAOMI_BRIDGE_SOAK_SLEEP_MS:'10',
    XIAOMI_BRIDGE_AUDIO_JSON:JSON.stringify([{name:cable,status:'OK'}]),
    XIAOMI_BRIDGE_AUDIO_FORMATS_JSON:JSON.stringify({cableInput:{sampleRateHz:48000},cableOutput:{sampleRateHz:48000}})
  };
  return { env, file, log:() => fs.readFileSync(env.LOG,'utf8') };
}

test('full qualification and output formats', windowsOnly, t => {
  const {env} = fixture(t);
  const r = parse(run(['-CheckOnly'],env),0);
  assert.equal(r.checks.length,6);
  assert.ok(r.checks.every(c => c.status === 'PASS'));
  assert.equal(r.device.model,'13 Ultra');
  assert.equal(r.battery.temperatureC,27.9);
  assert.equal(r.battery.levelPct,64);
  assert.equal(r.battery.usbPowered,true);
  assert.equal(r.battery.healthLabel,'Good');
  assert.equal(r.battery.maxChargingCurrentUa,500000);
  assert.equal(r.usb.hostConnected,false);
  assert.equal(r.cameras.frontSupported,true);
  assert.equal(r.cameras.backSupported,true);
  assert.deepEqual(r.cameras.frontCameraIds,['1']);
  assert.deepEqual(r.cameras.backCameraIds,['0']);
  assert.ok(r.cameras.entries.every(c => c.sizes.includes('1280x720') && c.fps.includes(30)));
  assert.equal(r.audio.cableInputFormat.sampleRateHz,48000);
  assert.equal(r.audio.cableOutputFormat.sampleRateHz,48000);
  assert.equal(r.audio.sdlAudioDeviceSupported,false);
  assert.equal(r.audio.routingMethod,'windows-volume-mixer');
  assert.equal(r.tools.obs.virtualCamRegistered,true);
  assert.equal(r.soak.status,'SKIPPED');
  assert.deepEqual(r.soak.samples,[]);
  assert.match(r.markdownReport,/^## A08 .*Issue #7 \/ #8/);
  assert.equal(r.markdownReport.match(/- \[x\]/g).length,6);
  for (const format of ['markdown','both']) {
    const p = run(['-OutputFormat',format],env);
    assert.equal(p.status,0,p.stderr);
    assert.match(p.stdout,/^## A08/);
    if (format === 'markdown') assert.doesNotMatch(p.stdout,/a08-qualification|```json/);
    else {
      const [md,json] = p.stdout.trim().split(/\r?\n\r?\n---\r?\n\r?\n```json\r?\n/);
      assert.match(json,/\r?\n```$/);
      assert.equal(JSON.parse(json.slice(0,-3)).markdownReport,md);
    }
  }
});

test('invalid options and CheckOnly conflicts stop before discovery or writes', windowsOnly, t => {
  const {env,file} = fixture(t);
  const out = file('never');
  for (const args of [
    ['-Resolution','720p'],['-Fps','241'],['-MaxTempC','24'],['-MinBatteryPct','101'],
    ['-SoakSeconds','7201'],['-SampleIntervalSeconds','0'],['-OutputFormat','xml'],
    ['-Serial','a&b'],['-AudioDevice','  '],['-JsonOut',' '],['-MarkdownOut',' '],
    ['-CheckOnly','-JsonOut',out],['-CheckOnly','-MarkdownOut',out],['-CheckOnly','-SoakSeconds','5']
  ]) {
    const p = run(args,env);
    assert.equal(p.status,1,args.join(' '));
    assert.ok(p.stderr);
    assert.ok(!fs.existsSync(out) && !fs.existsSync(env.LOG));
  }
});

for (const [name,options,id,status='FAIL',args=[]] of [
  ['hot',{temps:[435]},'battery_thermal'],
  ['overheat',{temps:[350],health:3},'battery_thermal'],
  ['low charge',{level:15},'battery_thermal'],
  ['unreadable',{unreadable:true},'battery_thermal'],
  ['warm',{temps:[395]},'battery_thermal','WARN'],
  ['cold',{health:7},'battery_thermal','WARN'],
  ['wireless',{devices:'192.168.1.50:5555 device'},'usb_link'],
  ['unconfigured',{drop:0},'usb_link'],
  ['no power',{unpowered:true},'usb_link','WARN'],
  ['high speed only',{noBackSize:true},'camera_720p30_front_back'],
  ['missing front',{noFront:true},'camera_720p30_front_back'],
  ['unsupported fps',{},'camera_720p30_front_back','FAIL',['-Fps','60']],
  ['thermal spike',{temps:[280,450,310]},'soak_stability','FAIL',soak],
  ['disconnect',{offline:1},'soak_stability','FAIL',soak],
  ['USB drop',{drop:1},'soak_stability','FAIL',soak]
]) test(name, windowsOnly, t => {
  const {env} = fixture(t,options);
  const r = parse(run(args,env),status === 'FAIL' ? 1 : 0);
  check(r,id,status);
  if (status === 'WARN') assert.equal(r.warnings.length,1);
  if (options.noBackSize) assert.deepEqual(r.cameras.backCameraIds,[]);
  if (args === soak) {
    assert.equal(r.soak.passed,false);
    assert.equal(r.soak.sampleCount,3);
    if (options.offline) assert.equal(r.soak.disconnectCount,1);
    if (options.drop) assert.equal(r.soak.usbDropCount,1);
    if (options.temps) assert.equal(r.soak.maxTempC,45);
  }
});

test('audio mismatch, unknown formats and missing COM registration', windowsOnly, t => {
  const {env} = fixture(t);
  env.XIAOMI_BRIDGE_AUDIO_FORMATS_JSON = JSON.stringify({cableInput:{sampleRateHz:48000},cableOutput:{sampleRateHz:44100}});
  const c = check(parse(run([],env),1),'vb_cable_48khz','FAIL');
  assert.match(c.remediation,/48000 Hz, 24-bit/);
  assert.match(c.remediation,/Volume mixer/);
  env.XIAOMI_BRIDGE_AUDIO_FORMATS_JSON = '{}';
  check(parse(run([],env),0),'vb_cable_48khz','WARN');
  delete env.XIAOMI_BRIDGE_AUDIO_FORMATS_JSON;
  env.XIAOMI_BRIDGE_OBS_VCAM_REGISTERED = 'false';
  const r = parse(run([],env),1);
  check(r,'vb_cable_48khz','WARN');
  assert.match(check(r,'obs_virtualcam','FAIL').remediation,/virtualcam-install\.bat/);
});

test('authorization and explicit serial selection', windowsOnly, t => {
  const {env,log} = fixture(t,{devices:serial+' unauthorized'});
  check(parse(run([],env),1),'adb_connection','FAIL');
  env.CASE = JSON.stringify({devices:serial+' device\nother device'});
  const r = parse(run([],env),1);
  check(r,'adb_connection','FAIL');
  assert.equal(r.device.selectionStatus,'ambiguous');
  assert.doesNotMatch(log(),/--list-cameras| shell /);
  const selected = parse(run(['-Serial',serial],env),0);
  check(selected,'adb_connection','PASS');
  assert.equal(selected.device.selectionStatus,'explicit');
});

test('stable soak writes both reports without BOM', windowsOnly, t => {
  const {env,file} = fixture(t,{temps:[280,305,310]});
  const json = file('out/report.json'), md = file('out/report.md');
  const r = parse(run([...soak,'-JsonOut',json,'-MarkdownOut',md],env),0);
  check(r,'soak_stability','PASS');
  assert.equal(r.soak.passed,true);
  assert.equal(r.soak.sampleCount,3);
  assert.equal(r.soak.tempDeltaC,3);
  assert.equal(r.soak.disconnectCount,0);
  assert.deepEqual(r.soak.samples.map(s=>s.temperatureC),[28,30.5,31]);
  assert.deepEqual(JSON.parse(fs.readFileSync(json,'utf8')),r);
  assert.equal(fs.readFileSync(md,'utf8'),r.markdownReport);
});

test('live workstation read-only diagnostic terminates with consistent JSON', windowsOnly, () => {
  const r = parse(run(['-CheckOnly'],clean));
  assert.equal(r.readOnly,true);
  assert.equal(r.event,'a08-qualification');
  assert.equal(r.checks.length,6);
  assert.match(r.markdownReport,/^## A08/);
  assert.doesNotMatch(r.markdownReport,/[^\x00-\x7f]/);
});
