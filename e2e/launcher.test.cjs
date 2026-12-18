"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { once } = require("node:events");

const ROOT = path.resolve(__dirname, "..");
const ENTRY = path.join(ROOT, "server/scripts/startShow.cjs");
const PS = path.join(ROOT, "start-show.ps1");
const HOST = "127.0.0.1";
const local = port => "http://" + HOST + ":" + port;
const offline = ["--no-studio", "--no-voice"];
const integration = process.env.RUN_LAUNCHER_SERVICES === "1";
const cwd = { cwd: ROOT, windowsHide: true };
function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "mc-e2e-"));
  t.after(() => {
    t.mock.reset();
    assert.equal(fs.realpathSync.native(dir), dir);
    assert.equal(path.dirname(dir), parent);
    assert.match(path.basename(dir), /^mc-e2e-\w+$/);
    fs.rmSync(dir, { recursive: true, maxRetries: 3 });
  });
  return dir;
}

function distFixture(t) {
  const dist = fixture(t);
  fs.mkdirSync(path.join(dist, "img"));
  fs.mkdirSync(path.join(dist, "worker"));
  const files = {
    "index.html": "<!doctype html><title>stage</title>\n",
    "admin.html": "<!doctype html><title>admin</title>\n",
    "lottery.js": "// vcPort noRig stage/presence\n",
    "admin.js": "// voiceDisabled studioDisabled rehearsalNotice mc-offline panicRevision expectedFailure demoWhole demoExtra demoAuto\n",
    "img/onigiri-winner.svg": "<svg></svg>\n",
    "worker/female-walk-01.webp": "RIFF0000WEBPVP8 ",
    "worker/male-walk-01.webp": "RIFF0000WEBPVP8 ",
    "mc-voice-worker.js": "// onigiri.llvc.1\n",
    "mc-voice-worklet.js": "// onigiri-converter\n"
  };
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dist, name), content, { flag: "wx" });
  }
  return dist;
}

async function listen(port = 0) {
  const server = net.createServer(socket => socket.destroy()).listen({ host: HOST, port, exclusive: true });
  await once(server, "listening");
  return server;
}
async function available(ports = [0, 0, 0]) {
  const servers = [];
  try {
    for (const port of ports) servers.push(await listen(port));
    return servers.map(s => s.address().port);
  } finally {
    await Promise.all(servers.map(s => new Promise(resolve => s.close(resolve))));
  }
}

const options = ([lottery, studio, voice], dir, args) => [
  "--rehearsal", "--lottery-port", String(lottery), "--studio-port", String(studio),
  "--voice-port", String(voice), "--rehearsal-dir", dir, ...args
];

function invoke(args, code = 1, ps = false) {
  const run = ps ? ["powershell.exe", "-NoProfile", "-File", PS] : [process.execPath, ENTRY];
  const result = spawnSync(run[0], [...run.slice(1), ...args], { ...cwd, timeout: 25000, encoding: "utf8" });
  assert.equal(result.status, code, result.error?.message || result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).pop());
}

// Scope all tests to explicitly synthetic data. Never fall back to a default event.
async function launch(ports, dir, args, action) {
  const child = spawn(process.execPath, [ENTRY, ...options(ports, dir, args)], {
    ...cwd, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, MC_NO_VOICE: "1", MC_NO_STUDIO: "1" }
  });
  const done = once(child, "close");
  const timer = setTimeout(() => child.kill(), 180000);
  child.stdin.on("error", () => {});
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const messages = [];
  lines.on("line", line => { if (line.startsWith("{")) messages.push(JSON.parse(line)); });
  try {
    for await (const line of lines) {
      if (!line.startsWith("{")) continue;
      const info = JSON.parse(line);
      if (info.event === "error") assert.fail(info.reason);
      if (info.event !== "ready") continue;
      assert.equal(info.rehearsal, true);
      assert.equal(info.offline, true);
      assert.equal(info.eventData.participants, 32);
      assert.equal(info.eventData.audioCoverage, true);
      assert.equal(fs.realpathSync.native(info.rehearsalDir), dir);
      assert.equal(info.stage, local(ports[0]) + "/");
      const api = async (route, body) => {
        const res = await fetch(info.stage + "api/" + route, {
          ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
          redirect: "error", signal: AbortSignal.timeout(3000)
        });
        assert.equal(res.status, 200, route);
        const policy = args.includes("--enable-devices") ? (args.includes("--no-voice") ? "microphone=()" : null) :
          "camera=(), microphone=()";
        assert.equal(res.headers.get("permissions-policy"), policy);
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
        return res.json();
      };
      return await action(info, api);
    }
    assert.fail("Launcher exited before ready");
  } finally {
    child.stdin.end("stop\n");
    const [exit] = await done;
    clearTimeout(timer);
    assert.equal(exit, 0, messages.find(m => m.event === "error")?.reason);
    assert.equal(messages.at(-1)?.event, "stopped");
    await available(ports);
  }
}

test("CLI and PowerShell check-only use no runtime files and reject conflicting options", async t => {
  const dir = fixture(t);
  const dist = distFixture(t);
  const p = await available();
  const base = options(p, dir, offline);
  const snapshot = () => ["", ...fs.readdirSync(dist, { recursive: true }).sort()].map(name => {
    const stat = fs.statSync(path.join(dist, name));
    return [name, stat.isDirectory(), stat.size, stat.mtimeMs];
  });
  const before = snapshot();
  const checked = invoke([...base, "--dist-dir", dist, "--check-only"], 0);
  assert.equal(checked.event, "check");
  assert.equal(checked.build.mode, "external");
  assert.equal(checked.build.dir, dist);
  if (process.platform === "win32") {
    const event = invoke(["-Rehearsal", "-CheckOnly", "-NoVoice", "-NoStudio", "-RehearsalDir", dir,
      "-LotteryPort", String(p[0]), "-DistDir", dist], 0, true);
    assert.equal(event.rehearsal, true);
    assert.deepEqual(event.ports, [p[0]]);
    assert.equal(event.build.mode, "external");
    assert.equal(event.build.dir, dist);
  }
  assert.deepEqual(snapshot(), before, "check-only must not modify the per-test dist directory");
  for (const flag of ["--demo-voices","--demo-backup","--enable-devices"]) {
    assert.match(invoke([flag, "--check-only", ...offline]).reason, /--rehearsal/);
  }
  assert.match(invoke([...base, "--demo-backup"]).reason, /--demo-voices/);
  assert.match(invoke([...base, "--data-dir", dir, "--cache-dir", dir]).reason, /forbids/);
  assert.match(invoke([...base, "--rebuild", "--no-build"]).reason, /Rebuild/);
  assert.match(invoke([...base, "--profiles", dir]).reason, /profiles/);
  assert.match(invoke([...base, "--dist-dir", dir]).reason, /front-end/);
  assert.match(invoke(options([p[0], p[0], p[2]], dir, [])).reason, /different/);
  assert.match(invoke(options([0, p[1], p[2]], dir, offline)).reason, /Invalid/);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.writeFileSync(path.join(dir, "owner.txt"), "keep", { flag: "wx" });
  assert.match(invoke([...base, "--check-only"]).reason, /isolated/);
  assert.equal(fs.readFileSync(path.join(dir, "owner.txt"), "utf8"), "keep");
  await available(p);
});

test("3B rejects event paths and missing rehearsal opt-in before service checks", t => {
  const root = fixture(t);
  const args = [...offline, "--check-only", "--demo-video",
    "--data-dir", path.join(root, "data"), "--cache-dir", path.join(root, "results")];
  assert.match(invoke(args).reason, /--rehearsal with --demo-video/);
  assert.match(invoke([...args, "--rehearsal"]).reason, /forbids event/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("event launcher protects the original backup and accepts only a completed, matching restore pair", async t => {
  const backup = require("../server/scripts/eventBackup.cjs");
  const root = fixture(t);
  const dist = distFixture(t);
  const data = path.join(root, "data"), cache = path.join(root, "cache");
  fs.mkdirSync(data);
  fs.mkdirSync(cache);
  const rows = {
    participants: ["ticket_no,participant_id,name,department,group,role,eligible",
      "T1,TEST1,TEST-ALPHA,TEST,TEST,FT,Y", "T2,TEST2,TEST-BETA,TEST,TEST,FT,Y"],
    pool_quotas: ["pool,group,role,winner_quota,allowed_tiers", "Demo,TEST,FT,2,Small|Grand"],
    prizes: ["prize_id,label,item_name,sub_items,tier,count,draw_count",
      "P1,SECOND,BOX,,Grand,1,1", "P2,FIRST,VOUCHER,,Small,1,1"]
  };
  for (const [name, lines] of Object.entries(rows)) {
    fs.writeFileSync(path.join(data, name + ".csv"), lines.join("\r\n") + "\r\n", { flag: "wx" });
  }
  const kit = path.join(root, "backup");
  const saved = backup.create({ data, cache, stopped: true, initial: true, out: kit });
  const trusted = { from: kit, sha256: saved.sha256 };
  const first = path.join(root, "first"), second = path.join(root, "second");
  backup.restore({ ...trusted, out: first });
  backup.restore({ ...trusted, out: second });
  const [port] = await available();
  const dirs = (folder, results = path.join(folder, "cache")) => [
    ...offline, "--offline", "--lottery-port", String(port),
    "--data-dir", path.join(folder, "data"), "--cache-dir", results
  ];
  const check = (...args) => invoke([...args, "--check-only"]).reason;
  assert.match(check(...dirs(kit)), /backup itself/);
  // Even without --check-only, a forbidden data path must fail before
  // loading a front-end or a service. An invalid dist keeps this test bounded.
  assert.match(invoke([...dirs(kit), "--dist-dir", root]).reason, /backup itself/);
  assert.match(check(...dirs(root, kit)), /backup itself/);
  assert.match(check(...dirs(first, path.join(second, "cache"))), /same completed restore/);
  assert.match(check(...dirs(first, path.join(first, "cahce"))), /same completed restore/);
  assert.equal(fs.existsSync(path.join(first, "cahce")), false);
  const verified = invoke([...dirs(first), "--dist-dir", dist, "--check-only"], 0);
  assert.equal(verified.rehearsal, false);
  assert.equal(verified.eventData.participants, 2);
  assert.deepEqual(fs.readdirSync(path.join(first, "cache")), []);
  fs.writeFileSync(path.join(second, "restore-complete.json"), "");
  assert.match(check(...dirs(second)), /Incomplete event restore/);
  for (const folder of [data, cache]) {
    const marker = path.join(folder, ".synthetic-testing");
    fs.writeFileSync(marker, "synthetic", { flag: "wx" });
    assert.match(check(...dirs(root)), /not event data/);
    fs.unlinkSync(marker);
  }
  assert.deepEqual(backup.verify(trusted), saved);
});

test("whole-phrase playback rejects missing rehearsal opt-ins before accessing a service", async t => {
  for (const extra of [[], ["--demo-voices"], ["--demo-voices", "--demo-backup"]]) {
    assert.match(invoke([...offline, "--check-only", "--demo-whole", ...extra]).reason, /--rehearsal/);
  }
  assert.match(invoke([...offline, "--rehearsal", "--demo-whole", "--check-only"]).reason, /--demo-voices/);
  assert.match(invoke([...offline, "--rehearsal", "--demo-voices", "--demo-extra", "--check-only"]).reason, /--demo-whole/);
  assert.match(invoke([...offline, "--demo-auto", "--check-only"]).reason, /--rehearsal/);
  assert.match(invoke([...offline, "--demo-voices", "--demo-whole", "--demo-extra", "--check-only"]).reason, /--rehearsal/);
  const dir = fixture(t);
  const args = [...offline, "--rehearsal", "--demo-voices", "--demo-whole", "--check-only"];
  assert.match(invoke([...args, "--data-dir", dir, "--cache-dir", dir]).reason, /forbids/);
  if (process.platform === "win32") {
    const check = ["-Rehearsal", "-DemoWhole", "-CheckOnly", "-NoStudio", "-NoVoice"];
    assert.match(invoke(check, 1, true).reason, /--demo-voices/);
  }
  const { prepareFixture } = require("./show-server.cjs");
  await assert.rejects(prepareFixture(dir, { demoWhole: true }), /needs the matching synthetic demo/);
  await assert.rejects(prepareFixture(dir, { demoVoices: true, demoExtra: true }), /requires the whole-phrase/);
  await assert.rejects(prepareFixture(dir, { demoVoices: true, demoAuto: true }), /requires the extended/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("resuming a whole-phrase rehearsal checks both the version marker and the installed role index", t => {
  const { checkVoiceLibrary } = require("./show-server.cjs");
  const { digest } = require("../server/speechPlan");
  const dir = fixture(t);
  const packs = path.join(dir, "data/audio_cache/packs");
  const version = "demo-whole-v1";
  const flags = { demoVoices:true, demoWhole:true };
  const selected = path.join(packs, "roles-" + version);
  fs.mkdirSync(selected, { recursive:true });
  fs.writeFileSync(path.join(dir, "demo-voices"), version, {flag:"wx"});
  const manifest = JSON.stringify({ synthetic:true, channel:"roles", version });
  fs.writeFileSync(path.join(selected, "manifest.json"), manifest, {flag:"wx"});
  const active = { version, hash:digest(manifest) };
  const pointer = path.join(packs, "roles.json");
  fs.writeFileSync(pointer, JSON.stringify({ active }), {flag:"wx"});
  checkVoiceLibrary(dir, flags);
  assert.throws(() => checkVoiceLibrary(dir, {...flags, demoExtra:true}), /change its voice library/);
  assert.throws(() => checkVoiceLibrary(dir, {demoVoices:true}), /change its voice library/);
  assert.throws(() => checkVoiceLibrary(dir, {}), /change its voice library/);
  for (const changed of [{ ...active, version:"demo-speech-v1" }, { ...active, hash:"0".repeat(64) }]) {
    fs.writeFileSync(pointer, JSON.stringify({ active:changed }));
    assert.throws(() => checkVoiceLibrary(dir, flags), /change its voice library/);
  }
  fs.writeFileSync(pointer, JSON.stringify({ active }));
  fs.mkdirSync(path.join(packs, "roles-demo-speech-v1"));
  assert.throws(() => checkVoiceLibrary(dir, flags), /change its voice library/);
});

test("occupied ports are never reused or stopped", async t => {
  const other = await listen();
  t.after(() => new Promise(resolve => other.close(resolve)));
  const dir = fixture(t);
  const p = await available();
  for (const i of [0, 1, 2]) {
    const selected = [...p];
    selected[i] = other.address().port;
    assert.match(invoke(options(selected, dir, [])).reason, /Cannot bind/);
    assert.ok(other.listening);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("explicit profile errors stop startup without reverting to the bundled reference", async t => {
  const dir = fixture(t);
  const p = await available();
  const file = path.join(fixture(t), "voice profiles.json");
  const args = options(p, dir, ["--no-studio", "--profiles", file]);
  assert.match(invoke(args).reason, /Missing -Profiles JSON/);
  if (process.platform === "win32") {
    assert.match(invoke(["-Rehearsal", "-NoStudio", "-LotteryPort", String(p[0]), "-VoicePort", String(p[2]),
      "-RehearsalDir", dir, "-Profiles", file], 1, true).reason, /Missing -Profiles JSON/);
  }
  fs.writeFileSync(file, "[", { flag: "wx" });
  assert.match(invoke(args).reason, /Cannot parse -Profiles/);
  if (integration) {
    for (const [spec, pattern] of [
      [{ file: "missing.onnx" }, /Missing local LLVC/],
      [{ file: graph, ratio: 100 }, /pitch ratio/],
      [{ file: graph, sha256: "0".repeat(64) }, /checksum/]
    ]) {
      fs.writeFileSync(file, JSON.stringify({ male_host: spec }));
      assert.match(invoke(args).reason, pattern);
    }
  }
  assert.deepEqual(fs.readdirSync(dir), []);
  await available(p);
});

test("isolated offline draw survives stop/start, duplicate cache ownership is refused", async t => {
  const dir = fixture(t);
  const dist = distFixture(t);
  const ports = await available();
  const old = await launch(ports, dir, [...offline, "--dist-dir", dist], async (info, api) => {
    assert.equal(info.build.mode, "external");
    assert.equal(info.build.dir, dist);
    assert.deepEqual(info.ports, [ports[0]]);
    const other = await available();
    const duplicate = invoke(options(other, dir, [...offline, "--dist-dir", info.build.dir]));
    assert.match(duplicate.reason, /cache is already in use/);
    const [formalPort] = await available();
    const formal = [...offline, "--check-only", "--offline", "--lottery-port", String(formalPort), "--dist-dir", info.build.dir];
    const data = path.join(dir, "data");
    const cache = path.join(dir, "results");
    assert.match(invoke([...formal, "--data-dir", data, "--cache-dir", cache]).reason, /not event data/);
    for (const folder of [data, cache]) {
      assert.equal(fs.readFileSync(path.join(folder, ".synthetic-testing"), "utf8"), "synthetic");
    }
    const out = path.join(dir, "forbidden");
    assert.throws(() => require("../server/scripts/eventBackup.cjs").create({
      data, cache, out, stopped: true, initial: true
    }), /REHEARSAL_SOURCE/);
    assert.equal(fs.existsSync(out), false);
    // Exercise the event check path with a clean set of fictional CSVs only.
    const empty = fixture(t);
    const clonedData = path.join(empty, "csv");
    fs.mkdirSync(clonedData);
    for (const name of ["awards", "participants", "prizes", "pool_quotas"]) {
      fs.copyFileSync(path.join(data, name + ".csv"), path.join(clonedData, name + ".csv"));
    }
    const checked = invoke([...formal, "--data-dir", clonedData, "--cache-dir", path.join(empty, "records")], 0);
    assert.equal(checked.event, "check");
    assert.equal(checked.rehearsal, false);
    assert.equal(checked.offline, true);
    assert.equal(checked.eventData.participants, 32);
    assert.deepEqual(fs.readdirSync(empty), ["csv"]);
    const stage = await api("state");
    const admin = await api("state?view=admin");
    assert.deepEqual(admin.director.rehearsal, {demoVoices:false, enableDevices:false});
    assert.equal(admin.director.offline,true);
    const bake = await fetch(info.stage+"api/admin/avatar/prebake", {method:"POST"});
    assert.equal(bake.status,409);
    assert.match((await bake.json()).error,/離線播放/);
    assert.equal(stage.director.rehearsal, undefined);
    assert.equal(admin.director.studioDisabled, true);
    assert.equal(admin.director.voiceDisabled, true);
    assert.equal(stage.director.vcPort, null);
    assert.equal(stage.director.noRig, true);
    const round = await api("draw", {
      prizeId: stage.selectedPrizeId, roundId: stage.nextRoundId,
      expectedVersion: stage.version, expectedShowSeq: stage.showSeq, requestId: "restart-test"
    });
    assert.equal(round.round.status, "pending");
    return { epoch: stage.serverEpoch, round: await api("rounds/" + round.roundId), id: round.roundId };
  });
  await launch(ports, dir, [...offline, "--no-build", "--dist-dir", dist], async (info, api) => {
    assert.equal(info.build.mode, "external");
    assert.equal(info.build.dir, dist);
    const stage = await api("state");
    assert.ok(stage.serverEpoch > old.epoch);
    assert.equal(stage.round.status, "interrupted");
    assert.equal(stage.round.roundId, old.id);
    const current = await api("rounds/" + old.id);
    assert.ok(current.winners?.length);
    assert.deepEqual(current.winners, old.round.winners);
  });
});

test("3B installs only in the selected rehearsal, waits for manual playback and checks every restart",
  { skip: process.env.RUN_LAUNCHER_VIDEO !== "1" }, async t => {
    const dir = fixture(t);
    const p = await available();
    const name = "3B-practice.webm";
    const original = fs.readFileSync(path.join(ROOT, "server/testing/fixtures", name));
    const folder = path.join(dir, "data/videos");
    const installed = path.join(folder, name);
    const video = [...offline, "--demo-video"];
    const preflight = options(p, dir, [...video, "--check-only"]);
    assert.equal(invoke(preflight, 0).demoVideo, true);
    if (process.platform === "win32") {
      const checked = invoke(["-Rehearsal", "-DemoVideo", "-NoStudio", "-NoVoice", "-CheckOnly",
        "-LotteryPort", String(p[0]), "-RehearsalDir", dir], 0, true);
      assert.equal(checked.demoVideo, true);
      assert.equal(checked.enableDevices, false);
    }
    assert.deepEqual(fs.readdirSync(dir), []);

    await launch(p, dir, offline, async (info, api) => {
      assert.deepEqual((await api("state?view=admin")).videos.items, []);
      const other = await available();
      assert.match(invoke(options(other, dir, [...video, "--dist-dir", info.build.dir])).reason, /cache is already in use/);
      assert.deepEqual(fs.readdirSync(folder), []);
    });
    assert.equal(invoke(preflight, 0).demoVideo, true);
    assert.deepEqual(fs.readdirSync(folder), []);
    for (const restart of [false, true]) {
      const before = restart && fs.statSync(installed, { bigint: true }).mtimeNs;
      await launch(p, dir, [...video, "--no-build"], async (info, api) => {
        assert.equal(info.demoVideo, true);
        assert.deepEqual(fs.readdirSync(folder), [name]);
        assert.deepEqual(fs.readFileSync(installed), original);
        if (restart) assert.equal(fs.statSync(installed, { bigint: true }).mtimeNs, before);
        const admin = await api("state?view=admin");
        assert.deepEqual(admin.director.rehearsal, { demoVoices: false, demoVideo: true, enableDevices: false });
        assert.deepEqual(admin.videos.items.map(item => item.filename), [name]);
        assert.equal(admin.videos.active.active, false);
        assert.deepEqual(admin.awards.missingVideos.map(item => item.videoFile).sort(), ["absent.mp4", "demo.webm"]);
        const response = await fetch(new URL(admin.videos.items[0].url, info.stage), {
          redirect: "error", signal: AbortSignal.timeout(3000), headers: { Range: "bytes=0-31" }
        });
        assert.equal(response.status, 206);
        assert.match(response.headers.get("content-type"), /^video\/webm/);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), original.subarray(0, 32));
        await api("admin/avatar/control", { action:"set-mode", mode:"video", expectedPlaybackRevision: admin.director.playbackRevision });
        const waiting = await api("state");
        assert.equal(waiting.director.mode, "video");
        assert.equal(waiting.director.rehearsal, undefined);
        assert.equal(waiting.video.active, false);
        assert.equal(waiting.director.live, "off");
        for (const mode of ["fullscreen", "corner"]) {
          await api("admin/videos/control", { action:"load-play", mode, filename:name });
          const { video: clip } = await api("state");
          assert.equal(clip.active, true);
          assert.equal(clip.status, "playing");
          assert.equal(clip.mode, mode);
          assert.equal(clip.filename, name);
          assert.equal(clip.loop, false);
          await api("admin/videos/control", { action:"stop" });
          const stopped = await api("state");
          assert.equal(stopped.video.active, false);
          assert.equal(stopped.director.mode, "video");
        }
      });
    }
    assert.match(invoke(options(p, dir, [...offline, "--check-only"])).reason, /3B practice video requires/);

    // Even a folder with no rehearsal markers must reject the reserved name
    // and a byte-identical practice clip accidentally copied under a new name.
    const event = fixture(t);
    const data = path.join(event, "data");
    const films = path.join(data, "videos");
    fs.mkdirSync(films, { recursive: true });
    for (const csv of ["participants", "prizes", "pool_quotas", "awards"]) {
      fs.copyFileSync(path.join(dir, "data", csv + ".csv"), path.join(data, csv + ".csv"));
    }
    const formal = [...offline, "--check-only", "--lottery-port", String(p[0]),
      "--data-dir", data, "--cache-dir", path.join(event, "results")];
    fs.writeFileSync(path.join(films, name), original, { flag:"wx" });
    assert.match(invoke(formal).reason, /3B practice video requires/);
    fs.renameSync(path.join(films, name), path.join(films, "renamed.webm"));
    assert.match(invoke(formal).reason, /Renamed 3B practice video/);
    assert.deepEqual(fs.readdirSync(event), ["data"]);

    const changed = Buffer.from(original);
    changed[changed.length - 1] ^= 1;
    fs.writeFileSync(installed, changed);
    assert.match(invoke(preflight).reason, /invalid 3B practice video/);
    assert.deepEqual(fs.readFileSync(installed), changed);
  });

const demo = process.env.RUN_LAUNCHER_DEMO === "1";
test("a synthetic Cantonese rehearsal can restart, but cannot become a tone or event library",
  {skip:!demo}, async t => {
    const dir = fixture(t);
    const p = await available();
    const base = [...offline, "--demo-voices"];
    for (const devices of [false,true]) {
      const args = devices ? [...base, "--enable-devices", "--no-build"] : base;
      await launch(p, dir, args, async (info, api) => {
        assert.equal(info.demoVoices,true);
        const a = await api("state?view=admin");
        assert.deepEqual(a.director.rehearsal,{demoVoices:true,enableDevices:devices});
        assert.equal((await api("state")).director.rehearsal,undefined);
        const control = async data => {
          const req = await fetch(info.stage+"api/admin/avatar/control", {
            method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(data)
          });
          assert.equal(req.status,409);
          return (await req.json()).error;
        };
        assert.match(await control({action:"set-voice",voiceId:"female_warm"}), /試聽包/);
        if (!devices) {
          for (const mode of ["live","face","upper","full"])
            assert.match(await control({action:"set-mode", mode}), /EnableDevices/);
        }
      });
    }
    assert.match(invoke(options(p,dir,[...offline,"--check-only"])).reason,/change its voice library/);
    assert.equal(fs.readFileSync(path.join(dir,"demo-voices"),"utf8"), "demo-speech-v1");
  });

test("spoken backup is opt-in, read back on restart and never swapped for a tone",
  {skip:process.env.RUN_LAUNCHER_BACKUP !== "1"}, async t => {
    const dir = fixture(t);
    const p = await available();
    const flags = [...offline, "--demo-voices", "--demo-backup"];
    for (const extra of [[], ["--no-build"]]) {
      await launch(p, dir, [...flags,...extra], async (info, api) => {
        assert.equal(info.demoBackup, true);
        const {director:d} = await api("state?view=admin");
        assert.deepEqual(d.rehearsal, {demoVoices:true, demoBackup:true, enableDevices:false});
        assert.equal(d.pack.edgeVersion, "demo-backup-v1");
        assert.equal(d.pack.activeVersion, "demo-speech-v1");
        assert.equal((await api("state")).director.rehearsal, undefined);
      });
    }
    assert.match(invoke(options(p,dir,[...offline,"--demo-voices","--check-only"])).reason,/change its backup library/);
    assert.equal(fs.readFileSync(path.join(dir,"demo-backup"),"utf8"), "demo-backup-v1");
    assert.equal(fs.existsSync(path.join(dir,"data/audio_cache/packs/edge-synthetic-1")),false);
  });

for (const [version, switchName, extended, automatic] of [
  ["demo-whole-v1", "RUN_LAUNCHER_WHOLE", false, false],
  ["demo-whole-v2", "RUN_LAUNCHER_EXTRA", true, false],
  ["demo-whole-v3", "RUN_LAUNCHER_AUTO", true, true]
]) {
  test(version + " starts and resumes with its selected backup only",
    {skip:process.env[switchName] !== "1"}, async t => {
      for (const backup of [false, true]) {
        const dir = fixture(t);
        const p = await available();
        const baseFlags = [...offline, ...(backup ? ["--demo-backup"] : [])];
        const flags = [...baseFlags, ...(automatic ? ["--demo-auto"] : ["--demo-voices", "--demo-whole",
          ...(extended ? ["--demo-extra"] : [])])];
        const preflight = invoke(options(p, dir, [...flags, "--check-only"]), 0);
        assert.equal(preflight.demoWhole, true);
        assert.equal(Boolean(preflight.demoExtra), extended);
        assert.equal(Boolean(preflight.demoAuto), automatic);
        assert.deepEqual(fs.readdirSync(dir), []);
        for (const extra of [[], ["--no-build"]]) {
          await launch(p, dir, [...flags, ...extra], async (info, api) => {
            assert.equal(info.demoWhole, true);
            assert.equal(Boolean(info.demoExtra), extended);
            assert.equal(Boolean(info.demoAuto), automatic);
            const {director:d} = await api("state?view=admin");
            assert.deepEqual(d.rehearsal, {demoVoices:true, demoWhole:true, ...(extended ? {demoExtra:true} : {}),
              ...(automatic ? {demoAuto:true} : {}),
              ...(backup ? {demoBackup:true} : {}), enableDevices:false});
            assert.equal(d.pack.activeVersion, version);
            assert.equal(d.pack.edgeVersion, backup ? "demo-backup-v1" : "synthetic-1");
            assert.equal(d.pack.error, null);
            assert.equal((await api("state")).director.rehearsal, undefined);
          });
        }
        const withoutWhole = [...baseFlags, "--demo-voices"];
        if (automatic) {
          const prior = [...withoutWhole, "--demo-whole", "--demo-extra", "--check-only"];
          assert.match(invoke(options(p, dir, prior)).reason, /change its voice library/);
        }
        if (extended) {
          const original = [...withoutWhole, "--demo-whole"];
          assert.match(invoke(options(p, dir, [...original, "--check-only"])).reason, /change its voice library/);
        }
        assert.match(invoke(options(p, dir, [...withoutWhole, "--check-only"])).reason, /change its voice library/);
        assert.equal(fs.readFileSync(path.join(dir, "demo-voices"), "utf8"), version);
        assert.equal(fs.existsSync(path.join(dir, "data/audio_cache/packs/roles-demo-speech-v1")), false);
      }
    });
}

test("local Studio Vite script sets exact headers and filters development plugins", t => {
  const { VITE } = require(ENTRY);
  const dir = fixture(t);
  const vite = path.join(dir, "node_modules", "vite");
  fs.mkdirSync(vite, { recursive: true });
  fs.writeFileSync(path.join(vite, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
  fs.writeFileSync(path.join(vite, "index.js"), `
    export const version = "stub";
    export function loadConfigFromFile() {
      return { config: { plugins: [
        { name: "vts-iphone-bridge" }, { name: "favicon-no-content" }, [{ name: "react" }],
        { name: "presence-dev" }, { name: "langcore-agent-driver-bridge" }, { name: "other" }
      ] } };
    }
    export function createServer({ server, plugins }) {
      console.log(JSON.stringify({ headers: server.headers, plugins }));
      return { listen() {}, close() {}, httpServer: { address: () => ({ port: server.port }) } };
    }
  `);
  for (const policy of ["camera=(), microphone=()", "microphone=()", ""]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", VITE, "5173", policy, dir],
      { cwd: dir, windowsHide: true, encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const [config, ready] = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(ready.ready, true);
    const headers = { "X-Content-Type-Options": "nosniff" };
    if (policy) headers["Permissions-Policy"] = policy;
    assert.deepEqual(config.headers, headers);
    assert.deepEqual(config.plugins, [
      { name: "favicon-no-content" }, [{ name: "react" }], { name: "langcore-agent-driver-bridge" }
    ]);
  }
});

const graph = path.join(ROOT, "artifacts/llvc/KoeAI-LLVC.llvc.onnx");
test("real local Studio and LLVC combinations, no browser or device", { skip: !integration }, async t => {
  let dist;
  const file = path.join(fixture(t), "voice profiles.json");
  const sha256 = require("node:crypto").createHash("sha256").update(fs.readFileSync(graph)).digest("hex");
  fs.writeFileSync(file, JSON.stringify({ male_host: { file: graph, sha256, ratio: 0.87 } }), { flag: "wx" });
  for (const [studio, voice] of [[true, true], [true, false], [false, true]]) {
    const dir = fixture(t);
    const ports = await available();
    const args = dist ? ["--dist-dir", dist] : [];
    if (!voice) args.push("--no-voice");
    if (!studio) args.push("--no-studio", "--profiles", file);
    await launch(ports, dir, args, async (info, api) => {
      dist = info.build.dir;
      const stage = await api("state");
      const admin = await api("state?view=admin");
      assert.equal(admin.director.studioDisabled, !studio);
      assert.equal(admin.director.voiceDisabled, !voice);
      assert.equal(stage.director.noRig, !studio);
      assert.equal(stage.director.vcPort, voice ? ports[2] : null);
      assert.equal(!!info.studio, studio);
      assert.equal(!!info.voice, voice);
      if (studio) {
        const res = await fetch(local(ports[1]) + "/", { signal: AbortSignal.timeout(3000) });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("permissions-policy"), "camera=(), microphone=()");
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      } else await available([ports[1]]);
      if (voice) {
        assert.equal(info.voice.protocol, "onigiri.llvc.1");
        assert.equal(info.voice.reference, studio);
        const status = await (await fetch(local(ports[2])+"/health")).json();
        assert.equal(status.reference,studio);
        assert.equal(status.blockSize,studio ? 416 : 832);
        if (studio) assert.match(status.referenceGraphSha256, /^[0-9a-f]{64}$/);
        else assert.equal(status.referenceGraphSha256, null);
        assert.equal(status.referenceGraphSha256,info.voice.referenceGraphSha256);
        assert.equal(status.blockMs,studio ? 26 : 52);
        assert.deepEqual(info.voice.profiles, studio ? ["female_lively", "female_warm", "male_host"] : ["male_host"]);
      } else await available([ports[2]]);
    });
  }
});

function eventFixture(t) {
  const root = fixture(t);
  const data = path.join(root, "data");
  const cache = path.join(root, "cache");
  const mirror = path.join(root, "usb-mirror");
  fs.mkdirSync(data);
  fs.mkdirSync(cache);
  const rows = {
    participants: ["ticket_no,participant_id,name,department,group,role,eligible",
      "T1,TEST1,TEST-ALPHA,TEST,TEST,FT,Y", "T2,TEST2,TEST-BETA,TEST,TEST,FT,Y"],
    pool_quotas: ["pool,group,role,winner_quota,allowed_tiers", "Demo,TEST,FT,2,Small|Grand"],
    prizes: ["prize_id,label,item_name,sub_items,tier,count,draw_count",
      "P1,SECOND,BOX,,Grand,1,1", "P2,FIRST,VOUCHER,,Small,1,1"]
  };
  for (const [name, lines] of Object.entries(rows)) {
    fs.writeFileSync(path.join(data, name + ".csv"), lines.join("\r\n") + "\r\n", { flag: "wx" });
  }
  return { data, cache, mirror };
}

test("H9 launcher wires --mirror-dir / MIRROR_DIR / -MirrorDir cleanly and enforces disjoint paths", async t => {
  const { data, cache, mirror } = eventFixture(t);
  const dist = distFixture(t);
  const ports = await available();

  // Rehearsal forbids --mirror-dir
  assert.match(invoke([...options(ports, fixture(t), offline), "--mirror-dir", mirror, "--check-only"]).reason, /forbids/);

  // Event check-only rejects overlapping/nested mirror paths
  const eventBase = [...offline, "--offline", "--lottery-port", String(ports[0]),
    "--dist-dir", dist, "--data-dir", data, "--cache-dir", cache];
  assert.match(invoke([...eventBase, "--mirror-dir", cache, "--check-only"]).reason, /disjoint/i);
  assert.match(invoke([...eventBase, "--mirror-dir", path.join(data, "nested"), "--check-only"]).reason, /disjoint/i);

  // Event check-only accepts disjoint --mirror-dir without mutating disk
  const chk = invoke([...eventBase, "--mirror-dir", mirror, "--check-only"], 0);
  assert.equal(chk.event, "check");
  assert.equal(chk.mirror.path, mirror);
  assert.equal(chk.mirror.exists, false);
  assert.equal(fs.existsSync(mirror), false, "--check-only must stay strictly read-only");

  // MIRROR_DIR env fallback also works on non-rehearsal check-only
  const envRun = spawnSync(process.execPath, [ENTRY, ...eventBase, "--check-only"], {
    ...cwd, timeout: 25000, encoding: "utf8", env: { ...process.env, MIRROR_DIR: mirror }
  });
  assert.equal(envRun.status, 0, envRun.stderr || envRun.stdout);
  const envChk = JSON.parse(envRun.stdout.trim().split(/\r?\n/).pop());
  assert.equal(envChk.mirror.path, mirror);

  // PowerShell -MirrorDir forwards cleanly on Windows
  if (process.platform === "win32") {
    const psChk = invoke(["-Offline", "-CheckOnly", "-NoStudio", "-NoVoice",
      "-LotteryPort", String(ports[0]), "-DataDir", data, "-CacheDir", cache, "-MirrorDir", mirror, "-DistDir", dist], 0, true);
    assert.equal(psChk.mirror.path, mirror);
    assert.equal(fs.existsSync(mirror), false);
  }

  // Real event launch forwards mirrorDir to createApp and mirrors committed state to disk
  const child = spawn(process.execPath, [ENTRY, ...eventBase, "--mirror-dir", mirror], {
    ...cwd, stdio: ["pipe", "pipe", "pipe"]
  });
  const done = once(child, "close");
  const timer = setTimeout(() => child.kill(), 120000);
  child.stdin.on("error", () => {});
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const messages = [];
  let sawReady = false;
  let failure = null;
  try {
    for await (const line of lines) {
      if (!line.startsWith("{")) continue;
      const info = JSON.parse(line);
      messages.push(info);
      if (info.event === "error") assert.fail(info.reason);
      if (info.event !== "ready") continue;
      sawReady = true;
      assert.equal(info.mirror.path, mirror);
      const admin = await (await fetch(info.stage + "api/state?view=admin", { signal: AbortSignal.timeout(3000) })).json();
      assert.equal(admin.mirror.enabled, true);
      assert.equal(admin.mirror.dir, mirror);
      const sel = await fetch(info.stage + "api/admin/select-prize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prizeId: "P1", expectedVersion: admin.version, expectedServerEpoch: admin.serverEpoch }),
        signal: AbortSignal.timeout(3000)
      });
      assert.equal(sel.status, 200);
      const deadline = Date.now() + 4000;
      let mirrored = false;
      while (Date.now() < deadline) {
        if (fs.existsSync(path.join(mirror, "state.json"))) { mirrored = true; break; }
        await new Promise(r => setTimeout(r, 80));
      }
      assert.equal(mirrored, true, "committed state.json should mirror into --mirror-dir");
      break;
    }
    assert.equal(sawReady, true, "Launcher exited before ready");
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    lines.close();
    child.stdin.end("stop\n");
    const [exit] = await done;
    clearTimeout(timer);
    if (!failure) assert.equal(exit, 0, messages.find(m => m.event === "error")?.reason);
    await available(ports);
  }
});

test("live PID leases protect old builds and Vite caches while dead and unleased builds are pruned", async t => {
  const root = fixture(t);
  const live = "0123456789abcdef-live", vite = "vite-6.1.0-live";
  const { leaseBuild, BUILD_OWNER_MARKER } = require(ENTRY);
  const leases = path.join(root, ".leases");
  const lease = await leaseBuild(root, () => ({ dir: path.join(root, live, "dist") }), vite);
  try {
    const dead = "0123456789abcdef-dead", unused = "vite-6.2.0-unused";
    const old = new Date(Date.now() - 3600000);
    const build = "0123456789abcdef-";
    const keep = [live, vite, "other", build + "unmarked", "vite-6.2.0-unmarked", build + "state",
      "vite-6.2.0-data", build + "invalid"];
    const remove = [dead, unused, build + "ready", build + "owned", "vite-6.2.0-dead"];
    for (const name of [...keep, ...remove]) {
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      if ([live, vite, unused, build + "owned", build + "state", "vite-6.2.0-data"].includes(name)) {
        fs.writeFileSync(path.join(dir, BUILD_OWNER_MARKER), JSON.stringify({
          managedBy: "startShow", kind: name.startsWith("vite-") ? "vite-cache" : "build"
        }));
      }
      if (name === build + "ready") fs.writeFileSync(path.join(dir, "ready.json"), '{"key":"k","output":"o"}');
      if (name === build + "invalid") fs.writeFileSync(path.join(dir, "ready.json"), '{"key":"k"}');
      if (name === build + "state") fs.writeFileSync(path.join(dir, "state.json"), "{}");
      if (name === "vite-6.2.0-data") fs.writeFileSync(path.join(dir, "participants.csv"), "");
      fs.utimesSync(dir, old, old);
    }
    const exited = spawnSync(process.execPath, ["-e", ""]);
    fs.writeFileSync(path.join(leases, "dead.json"), JSON.stringify({
      pid: exited.pid, distName: dead, viteCacheName: "vite-6.2.0-dead"
    }));
    const result = spawnSync(process.execPath, ["-e",
      "require(process.argv[1]).leaseBuild(process.argv[2], () => ({dir: process.cwd()})).then(l => l.release())",
      ENTRY, root], cwd);
    assert.equal(result.status, 0, String(result.stderr));
    for (const name of keep) assert.ok(fs.existsSync(path.join(root, name)), name);
    for (const name of remove) assert.ok(!fs.existsSync(path.join(root, name)), name);
  } finally {
    lease.release();
  }
  assert.deepEqual(fs.readdirSync(leases), []);
});


test("event paths cannot overlap managed builds through CLI or direct verification", t => {
  const { BUILDS, verifyData } = require(ENTRY);
  const { data, cache, mirror } = eventFixture(t);
  const alias = path.join(path.dirname(data), "repo");
  fs.symlinkSync(ROOT, alias, "junction");
  for (const name of ["data", "cache", "mirror"]) {
    for (const dir of [BUILDS, path.dirname(BUILDS), path.join(BUILDS, "nested"), path.join(alias, "artifacts")]) {
      const paths = { data, cache, mirror, [name]: dir };
      const args = Object.entries(paths).flatMap(([key, value]) => ["--" + key + "-dir", value]);
      const expected = /disjoint from the managed build directory/;
      assert.match(invoke([...offline, "--offline", "--check-only", ...args]).reason, expected);
      assert.throws(() => verifyData({ dataDir: paths.data, cacheDir: paths.cache, mirrorDir: paths.mirror }), expected);
    }
  }
});

const windowsOnly = { skip: process.platform !== "win32" };
test("PowerShell preserves spaced event paths and drive roots in native argv", windowsOnly, async t => {
  const { data, cache, mirror } = eventFixture(t);
  const dist = distFixture(t);
  const dirs = [data, cache, mirror].map(dir => dir + " space");
  fs.renameSync(data, dirs[0]);
  fs.renameSync(cache, dirs[1]);
  const stub = path.join(fixture(t), "argv.cjs");
  fs.writeFileSync(stub, "console.log(JSON.stringify(process.argv.slice(2))); process.exit(0)");
  const root = path.parse(ROOT).root;
  for (const suffix of ["\\", "/"]) {
    const args = ["-Offline", "-CheckOnly", "-NoStudio", "-NoVoice", "-LotteryPort", String((await available())[0]),
      "-DataDir", dirs[0] + suffix, "-CacheDir", dirs[1] + suffix, "-MirrorDir", dirs[2] + suffix];
    const info = invoke([...args, "-DistDir", dist], 0, true);
    assert.equal(info.mirror.path, dirs[2]);
    assert.equal(info.eventData.participants, 2);
    const result = spawnSync("powershell.exe", ["-NoProfile", "-File", PS, ...args, "-DistDir", root],
      { ...cwd, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--require=" + JSON.stringify(stub) } });
    assert.equal(result.status, 0, result.stderr);
    const argv = JSON.parse(result.stdout);
    for (const [i, name] of ["data", "cache", "mirror", "dist"].entries()) {
      assert.equal(argv[argv.indexOf("--" + name + "-dir") + 1], [...dirs, root][i]);
    }
  }
});

test("PowerShell rejects embedded quotes in voice arguments", windowsOnly, () => {
  for (const param of ["VoiceEngine", "MeanvcSteps"]) {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-Command",
      "& ./start-show.ps1 -Offline -CheckOnly -" + param + " ('a' + [char]34 + 'b')"],
      { ...cwd, encoding: "utf8", timeout: 10000 });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes("Invalid " + param + " (embedded quote)"), result.stderr);
  }
});

test("PowerShell rejects embedded quotes", windowsOnly, () => {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-Command",
    "& ./start-show.ps1 -Offline -CheckOnly -NoStudio -NoVoice -DataDir ('a' + [char]34 + 'b')"],
  { ...cwd, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /embedded quote/i);
});

test("verifyData compares audit bytes and distinguishes absent audits with and without records", t => {
  const { data, cache } = eventFixture(t);
  const help = require("../server/help");
  const audit = path.join(cache, help.AUDIT_CSV_FILENAME);
  function verify(...expected) {
    const { auditPresent, auditMatches, auditPending } = require(ENTRY).verifyData({ dataDir: data, cacheDir: cache });
    assert.deepEqual([auditPresent, auditMatches, auditPending], expected);
  }
  verify(false, null, false);
  const records = [{ recordId: "R1", prizeId: "P1", itemName: "BOX", ticketNo: "T1", participantId: "TEST1",
    name: "TEST-ALPHA", pool: "Demo", tier: "Grand", drawnAt: new Date().toISOString(), status: "VALID" }];
  fs.writeFileSync(path.join(cache, help.STATE_FILENAME), JSON.stringify({ version: 1, selectedPrizeId: null, records }));
  verify(false, null, true);
  fs.writeFileSync(audit, help.buildAuditCsv(records));
  verify(true, true, false);
  fs.appendFileSync(audit, "stale");
  verify(true, false, true);
});

test("LLVC requires CPU inference and reports optional CUDA independently", t => {
  const profiles = path.join(fixture(t), "profiles.json");
  const file = path.join(path.dirname(profiles), "dummy.onnx");
  fs.writeFileSync(file, "model");
  const sha256 = require("node:crypto").createHash("sha256").update("model").digest("hex");
  fs.writeFileSync(profiles, JSON.stringify({ male_host: { file, sha256 } }));
  const versions = Object.fromEntries(fs.readFileSync(path.join(path.dirname(ENTRY), "requirements-voice.txt"), "utf8")
    .split(/\r?\n/).filter(line => line.includes("==")).map(line => line.split("==")));
  const cpu = "CPUExecutionProvider", cuda = "CUDAExecutionProvider";
  function run(inference, cpuOk, cudaOk) {
    return require(ENTRY).voiceInfo({ profiles, python: process.execPath, voiceEngine: "llvc", inference }, (_, args) => {
      const provider = args.at(-1);
      const value = [cpu, cuda].includes(provider) ? { ok: provider === cpu ? cpuOk : cudaOk, providers: [provider] }
        : { importsOk: true, versions, providers: [cuda, cpu] };
      return { status: 0, stdout: JSON.stringify(value) };
    });
  }
  for (const mode of ["cpu", "auto"]) assert.throws(() => run(mode, false, true), /LLVC CPU inference probe failed/);
  for (const ok of [false, true]) {
    const info = run("auto", true, ok);
    assert.equal(info.inferenceProbeOk, true);
    assert.equal(info.inferenceProbe.provider, cpu);
    assert.equal(info.gpuProbe.provider, cuda);
    assert.equal(info.gpuProbe.ok, ok);
    assert.equal(info.cudaProbeOk, ok);
  }
});

test("voice startup budgets and service timeout are enforced", async t => {
  const { service, voiceStartupTimeoutMs } = require(ENTRY);
  assert.equal(voiceStartupTimeoutMs("llvc"), 45000);
  assert.equal(voiceStartupTimeoutMs("meanvc2-cuda"), 120000);
  assert.equal(voiceStartupTimeoutMs("rvc-cuda"), 120000);
  const children = [];
  const ready = service("silent", process.execPath, ["-e", "process.stdin.resume()"], ROOT, children,
    { startupTimeoutMs: 100 });
  t.after(() => children[0].close());
  await assert.rejects(ready, /startup timed out/);
  const closing = children[0].close();
  assert.equal(children[0].close(), closing);
  await closing;
});

for (const orphan of [false, true]) {
  test(orphan ? "service bounds shutdown with orphaned pipes" : "service kills the Windows process tree",
    { skip: !orphan && process.platform !== "win32", timeout: 10000 }, async t => {
      const children = [];
      const script = [
        'const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 15000)"],',
        '  { windowsHide: true, stdio: ["ignore", "inherit", "inherit"] });',
        'child.unref();',
        'console.log(JSON.stringify({ ready: true, pid: process.pid, grandchild: child.pid }));',
        orphan ? '' : 'setTimeout(()=>{}, 15000);'
      ].join("\n");
      const ready = require(ENTRY).service("tree", process.execPath, ["-e", script], ROOT, children, {
        startupTimeoutMs: 3000, closeGraceMs: 100, closeForceMs: orphan ? 200 : 2500,
        ...(orphan ? { killTree() {} } : {})
      });
      t.after(() => children[0].close());
      const { pid, grandchild } = await ready;
      t.after(() => {
        for (const id of [pid, grandchild]) {
          try { process.kill(id, "SIGKILL"); } catch { /* Already gone. */ }
        }
      });
      if (orphan) await new Promise(resolve => setTimeout(resolve, 200));
      const start = Date.now();
      await children[0].close();
      assert.ok(Date.now() - start < (orphan ? 1200 : 4000));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      if (!orphan) assert.throws(() => process.kill(grandchild, 0), { code: "ESRCH" });
    });
}

test("primitive JSON leases suspend pruning without blocking a new launcher", async t => {
  const { leaseBuild } = require(ENTRY);
  const root = fixture(t);
  const leases = path.join(root, ".leases");
  const old = path.join(root, "0123456789abcdef-unknown");
  fs.mkdirSync(leases);
  fs.mkdirSync(old);
  fs.utimesSync(old, 1, 1);
  for (const malformed of [null, 123, "x", false]) {
    fs.writeFileSync(path.join(leases, "bad.json"), JSON.stringify(malformed));
    const lease = await leaseBuild(root, () => ({ dir: path.join(root, "current", "dist") }));
    try {
      assert.ok(fs.existsSync(old), "unknown ownership must suspend pruning");
      assert.equal(fs.readdirSync(leases).length, 2);
    } finally {
      lease.release();
    }
    assert.deepEqual(fs.readdirSync(leases), ["bad.json"]);
  }
});

test("legacy wrapper falls back to -NoVoice with a broken python.exe", {skip:process.platform !== "win32"}, t => {
  const root = fixture(t);
  const wrapper = path.join(root, "start-with-aimc.ps1");
  fs.copyFileSync(path.join(ROOT, path.basename(wrapper)), wrapper);
  fs.writeFileSync(path.join(root, "start-show.ps1"),
    "param([int]$LotteryPort,[switch]$NoStudio,[switch]$NoVoice,[switch]$CheckOnly,[switch]$Offline,[string]$VoicePython)\n" +
    "if ($NoVoice -and $CheckOnly -and $Offline) { exit 0 }; exit 2");
  const python = path.join(root, "artifacts/mc-onnx/Scripts/python.exe");
  fs.mkdirSync(path.dirname(python), {recursive:true});
  fs.writeFileSync(python, "broken interpreter");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-File", wrapper, "-Offline", "-CheckOnly"],
    {...cwd, timeout:15000, encoding:"utf8"});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /-NoVoice/);
});

test("legacy wrapper forwards -VoicePython when probe succeeds and falls back when broken", {skip:process.platform !== "win32"}, t => {
  const root = fixture(t);
  const wrapper = path.join(root, "start-with-aimc.ps1");
  fs.copyFileSync(path.join(ROOT, path.basename(wrapper)), wrapper);
  fs.writeFileSync(path.join(root, "start-show.ps1"),
    "param([int]$LotteryPort,[switch]$NoStudio,[switch]$NoVoice,[switch]$CheckOnly,[switch]$Offline,[string]$VoicePython)\n" +
    "Write-Output \"FORWARD:$NoVoice|$VoicePython\"\n" +
    "exit 0\n");
  const broken = path.join(root, "custom-broken.exe");
  fs.writeFileSync(broken, "not an exe");
  const fallback = spawnSync("powershell.exe", ["-NoProfile", "-File", wrapper, "-Offline", "-CheckOnly", "-VoicePython", broken],
    {...cwd, timeout:15000, encoding:"utf8"});
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stdout, /FORWARD:True\|/);

  const empty = spawnSync("powershell.exe", ["-NoProfile", "-File", wrapper, "-Offline", "-CheckOnly", "-VoicePython", "   "],
    {...cwd, timeout:15000, encoding:"utf8"});
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /Empty path: VoicePython/);

  const pyLookup = spawnSync("where.exe", ["python.exe"], {...cwd, timeout:5000, encoding:"utf8"});
  const sysPython = pyLookup.status === 0 ? pyLookup.stdout.trim().split(/\r?\n/)[0]?.trim() : "";
  if (sysPython && fs.existsSync(sysPython)) {
    const stubs = path.join(root, "py-stubs");
    fs.mkdirSync(stubs);
    for (const mod of ["numpy", "onnxruntime", "soundfile", "websockets"]) {
      fs.writeFileSync(path.join(stubs, mod + ".py"), "");
    }
    const forwarded = spawnSync("powershell.exe", ["-NoProfile", "-File", wrapper, "-Offline", "-CheckOnly", "-VoicePython", sysPython],
      {...cwd, timeout:15000, encoding:"utf8", env: { ...process.env, PYTHONPATH: stubs }});
    assert.equal(forwarded.status, 0, forwarded.stderr);
    assert.ok(forwarded.stdout.includes(`FORWARD:False|${sysPython}`), forwarded.stdout);
  }
});

test("check-only distinguishes manifest coverage from missing and corrupt WAV files", async t => {
  const { data, cache } = eventFixture(t);
  const dist = distFixture(t);
  const { prepareJobs, reviewToken } = require("../server/audioPacks");
  const { timedSegments } = require("../server/audioFormat");
  const digest = bytes => require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const jobs = prepareJobs(require("../server/csvData").loadDataFiles(data),
    { version:"test", model:"test", roles:[{voiceId:"female_lively"}] });
  const packs = path.join(data, "audio_cache/packs");
  const folder = path.join(packs, "roles-test");
  fs.mkdirSync(path.join(folder, "audio"), {recursive:true});
  const bytes = Buffer.alloc(16044);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  const sha256 = digest(bytes);
  for (const row of jobs.entries) {
    Object.assign(row, {sha256, ext:"wav", bytes:bytes.length, durationMs:1000,
      timingSource:"estimated", segments:timedSegments(row.spokenText, 1000)});
    row.approval = reviewToken(row);
  }
  const manifest = JSON.stringify(jobs);
  fs.writeFileSync(path.join(folder, "manifest.json"), manifest);
  fs.writeFileSync(path.join(packs, "roles.json"), JSON.stringify({active:{version:"test",hash:digest(manifest)}}));
  const file = path.join(folder, "audio", sha256 + ".wav");
  const [port] = await available();
  const check = () => invoke([...offline, "--check-only", "--lottery-port", String(port),
    "--dist-dir", dist, "--data-dir", data, "--cache-dir", cache], 0).eventData.packs.rolesCoverage;
  for (const fault of ["missingFiles", "corruptFiles"]) {
    if (fault === "corruptFiles") fs.writeFileSync(file, Buffer.alloc(bytes.length, 1));
    const report = check();
    assert.equal(report.manifestAllReady, true);
    assert.equal(report.uniqueFiles, 1);
    assert.equal(report[fault], 1);
    assert.equal(report.verifiedAllReady, false);
    assert.equal(report.allReady, false);
    assert.equal(fs.existsSync(file), fault === "corruptFiles");
  }
  fs.writeFileSync(file, bytes);
  assert.equal(check().allReady, true);
  jobs.entries.at(-1).bytes += 1;
  const wrongLength = JSON.stringify(jobs);
  fs.writeFileSync(path.join(folder, "manifest.json"), wrongLength);
  fs.writeFileSync(path.join(packs, "roles.json"), JSON.stringify({active:{version:"test",hash:digest(wrongLength)}}));
  assert.equal(check().corruptFiles, 1);
});

const voicePython = path.join(ROOT, "artifacts/mc-onnx/Scripts/python.exe");
const meanArgs = ["--no-studio", "--voice-engine", "meanvc2-cuda"];
function meanAvailable() {
  if (![voicePython, "artifacts/meanvc2-pilot/content_80ms.onnx", "artifacts/meanvc2-pilot/dit_40ms.onnx",
    "artifacts/meanvc2-pilot/vocoder.onnx", "artifacts/mc-two-01/anchors.json"]
    .every(file => fs.existsSync(path.resolve(ROOT, file)))) return false;
  return cudaAvailable();
}

function cudaAvailable() {
  return spawnSync(voicePython, ["-B", "-c",
    "import onnxruntime as ort, sys; sys.exit(int('CUDAExecutionProvider' not in ort.get_available_providers()))"],
  { ...cwd, timeout: 10000 }).status === 0;
}

test("GPU CLI rejects conflicting engines, CPU overrides and invalid steps", () => {
  for (const [args, pattern] of [
    [["--voice-engine", "unsupported"], /Unsupported --voice-engine/],
    [[...meanArgs, "--inference", "cpu"], /requires CUDA inference/],
    [["--voice-engine", "rvc-cuda"], /pinned -Profiles/],
    [["--voice-engine", "llvc", "--meanvc-steps", "1"], /requires --voice-engine/],
    [["--no-voice", "--meanvc-steps", "1"], /requires --voice-engine/],
    [[...meanArgs, "--meanvc-steps", "3"], /steps 1 or 2/],
    [[...meanArgs, "--meanvc-anchors", ".", "--profiles", "voices.json"], /--meanvc-anchors.*--profiles/]
  ]) assert.match(invoke([...args, "--check-only"]).reason, pattern);
});

test("GPU manifest probe accepts leading diagnostics and reports effective MeanVC2 steps", () => {
  const { gpuProfiles } = require(ENTRY);
  const config = { voiceEngine: "meanvc2-cuda", meanvcSteps: 2 };
  const blockSizes = { female_lively: 640, male_host: 640 };
  for (const stepsByVoice of [{ female_lively: 1, male_host: 1 }, { female_lively: 1, male_host: 2 }]) {
    const stdout = "provider diagnostics\r\n" + JSON.stringify({ blockSizes, stepsByVoice }) + "\r\n";
    const info = gpuProfiles(config, () => ({ status: 0, stdout }));
    assert.deepEqual(info.steps, stepsByVoice.male_host === 1 ? 1 : stepsByVoice);
  }
  assert.throws(() => gpuProfiles(config, () => ({ status: 0, stdout: "invalid JSON\n" })),
    { reason: "Verify GPU voice interpreter, numpy, soundfile and websockets" });
});

test("torch-only preflight reports CUDA and cuDNN only after a successful probe", () => {
  const { gpuProfiles } = require(ENTRY);
  const config = { voiceEngine: "rvc-cuda" };
  const stdout = JSON.stringify({ blockSizes: { male_host: 640 }, tuning: { male_host: { format: "rvc-pth-v2" } } });
  const probe = status => (_, args, opts) => {
    if (args[4].includes("torch.cuda.is_available")) {
      assert.match(args[4], /from rvc import load_cuda_synthesizer/);
      assert.ok(args[4].includes('(torch.ones((2, 2), device="cuda") @ torch.ones((2, 2), device="cuda")).sum().item()'));
      assert.equal(opts.timeout, 90000);
      assert.equal(opts.env.CUDA_CACHE_DISABLE, process.env.CUDA_CACHE_DISABLE);
      return { status, stderr: status ? "sm_120: no kernel image" : "" };
    }
    return { status: 0, stdout };
  };
  assert.throws(() => gpuProfiles(config, probe(1)), /rvc\.load_cuda_synthesizer.*torch CUDA with cuDNN/);
  const info = gpuProfiles(config, probe(0));
  assert.equal(info.runtime, "torch");
  assert.equal(info.cudaAvailable, true);
  assert.equal(info.cudnnAvailable, true);
  assert.equal(info.inferenceProbeOk, true);
});

test("probeInference allows NVIDIA PTX cache and uses 90s timeout for CUDA probes", t => {
  const { probeInference } = require(ENTRY);
  const prevCacheDisable = process.env.CUDA_CACHE_DISABLE;
  delete process.env.CUDA_CACHE_DISABLE;
  t.after(() => {
    if (prevCacheDisable === undefined) delete process.env.CUDA_CACHE_DISABLE;
    else process.env.CUDA_CACHE_DISABLE = prevCacheDisable;
  });

  const calls = [];
  const spy = (python, args, opts) => {
    calls.push({ python, args, opts });
    const provider = args.at(-1);
    return { status: 0, stdout: JSON.stringify({ ok: true, providers: [provider] }) + "\n" };
  };

  const cuda = probeInference("python.exe", "CUDAExecutionProvider", spy);
  assert.deepEqual(cuda, { provider: "CUDAExecutionProvider", providers: ["CUDAExecutionProvider"], ok: true });
  assert.equal(calls[0].opts.timeout, 90000);
  assert.notEqual(calls[0].opts.env.CUDA_CACHE_DISABLE, "1");
  assert.equal(calls[0].opts.env.CUDA_CACHE_DISABLE, undefined);

  const cpu = probeInference("python.exe", "CPUExecutionProvider", spy);
  assert.deepEqual(cpu, { provider: "CPUExecutionProvider", providers: ["CPUExecutionProvider"], ok: true });
  assert.equal(calls[1].opts.timeout, 15000);
  assert.notEqual(calls[1].opts.env.CUDA_CACHE_DISABLE, "1");

  const failed = probeInference("python.exe", "CUDAExecutionProvider", () => ({ status: 1, stdout: "" }));
  assert.deepEqual(failed, { provider: "CUDAExecutionProvider", ok: false, providers: [] });
});

test("formatErrorReason surfaces missing module detail and npm ci hint on MODULE_NOT_FOUND", () => {
  const { formatErrorReason } = require(ENTRY);
  const missing = Object.assign(new Error("Cannot find module 'express'\nRequire stack:\n- server/server.js"), {
    code: "MODULE_NOT_FOUND"
  });
  const reason = formatErrorReason(missing);
  assert.match(reason, /MODULE_NOT_FOUND/);
  assert.match(reason, /Cannot find module 'express'/);
  assert.match(reason, /npm ci/);
  assert.equal(formatErrorReason({ reason: "Explicit reason", code: "MODULE_NOT_FOUND" }), "Explicit reason");
  assert.equal(formatErrorReason({ code: "EACCES", message: "denied" }), "EACCES");
});

test("verifyData separates media/pack I/O failures from lottery dataset mismatch", t => {
  const Module = require("node:module");
  const origLoad = Module._load;
  t.after(() => { Module._load = origLoad; });
  const root = fixture(t);
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "cache");
  fs.mkdirSync(dataDir);
  fs.mkdirSync(cacheDir);
  let stateMismatch = false;
  let videoIoError = false;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === ENTRY) {
      if (request === "../csvData") {
        return {
          loadDataFiles: () => ({ ok: true, participants: [1, 2], prizes: [] }),
          loadAwardsFile: () => ({ errors: [], sections: [] })
        };
      }
      if (request === "../../product/src/lottery/lotteryEngine.cjs") {
        return { validateDataset: () => ({ ok: true }) };
      }
      if (request === "../help") {
        return {
          STATE_FILENAME: "state.json",
          BACKUP_FILENAME: "state.json.bak",
          AUDIT_CSV_FILENAME: "lottery_results.csv",
          readOptional: () => null,
          loadState: () => ({ records: [], version: 1, schemaVersion: 2 })
        };
      }
      if (request === "../lotteryState") {
        return {
          assertMatchesDataset: () => {
            if (stateMismatch) throw new Error("dataset mismatch");
          }
        };
      }
      if (request === "../mediaStore") {
        return {
          isAllowedVideoFilename: () => false,
          scanVideoFiles: () => {
            if (videoIoError) throw Object.assign(new Error("disk read failed"), { code: "EIO" });
            return [];
          }
        };
      }
      if (request === "../speechPlan") {
        return { buildExpectedClipPlan: () => [] };
      }
    }
    return origLoad.apply(this, arguments);
  };
  try {
    const { verifyData } = require(ENTRY);

    const ok = verifyData({ dataDir, cacheDir }, true);
    assert.equal(ok.participants, 2);
    assert.equal(ok.missingAwardVideoCount, 0);

    stateMismatch = true;
    assert.throws(() => verifyData({ dataDir, cacheDir }, true), /Event results do not match the dataset/);
    stateMismatch = false;

    videoIoError = true;
    assert.throws(
      () => verifyData({ dataDir, cacheDir }, true),
      err => /Cannot inspect event audio packs or videos: EIO/.test(err.reason) && !/do not match the dataset/.test(err.reason)
    );
  } finally {
    Module._load = origLoad;
  }
});

test("PowerShell rejects empty and whitespace MeanvcSteps", { skip: process.platform !== "win32" }, () => {
  for (const value of ["", "   "]) {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-Command",
      "& './start-show.ps1' -Offline -CheckOnly -VoiceEngine meanvc2-cuda -MeanvcSteps '" + value + "'"],
      { ...cwd, timeout: 10000, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Empty MeanvcSteps/);
  }
});

test("RVC preflight rejects tampered weights", { skip: !fs.existsSync(voicePython) }, async t => {
  const dir = fixture(t);
  const profiles = path.join(dir, "voices.json");
  fs.writeFileSync(path.join(dir, "model.onnx"), "tampered");
  fs.writeFileSync(profiles, JSON.stringify({ male_host: { file: "model.onnx", sha256: "0".repeat(64) } }));
  const args = options(await available(), fixture(t), ["--no-studio", "--voice-engine", "rvc-cuda",
    "--profiles", profiles, "--check-only"]);
  assert.match(invoke(args).reason, /SHA-256 mismatch/);
});

test("MeanVC2 check-only leaves local models and rehearsal untouched", async t => {
  if (!meanAvailable()) return t.skip("Local CUDA and MeanVC2 required");
  const dir = fixture(t);
  const snapshot = () => ["meanvc2-pilot", "mc-two-01", "show-dist"].map(name => {
    const folder = path.join(ROOT, "artifacts", name);
    return fs.existsSync(folder) ? fs.readdirSync(folder).map(f => [f, fs.lstatSync(path.join(folder, f)).mtimeMs]) : [];
  });
  const before = snapshot();
  const ports = await available();
  const info = invoke(options(ports, dir, [...meanArgs, "--check-only", "--meanvc-steps", "1"]), 0);
  assert.equal(info.voice.provider, "CUDAExecutionProvider");
  assert.equal(info.voice.steps, 1);
  assert.equal(info.voice.inferenceProbeOk, true);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(snapshot(), before);
  await available(ports);
});

test("real MeanVC2 CUDA launcher health", { skip: !integration }, async t => {
  if (!meanAvailable()) return t.skip("Local CUDA and MeanVC2 required");
  const ports = await available();
  await launch(ports, fixture(t), meanArgs, async info => {
    const health = await (await fetch(local(ports[2]) + "/health", { signal: AbortSignal.timeout(4000) })).json();
    assert.equal(health.engine, "MeanVC2");
    assert.equal(health.provider, "CUDAExecutionProvider");
    assert.equal(health.blockSize, 640);
    assert.equal(health.backstageLatencyWarning, true);
    assert.deepEqual(health.profileRevisions, info.voice.profileRevisions);
  });
});

test("custom MeanVC2 launcher health matches per-voice step overrides", { skip: !integration }, async t => {
  if (!meanAvailable()) return t.skip("Local CUDA and MeanVC2 required");
  const dir = fixture(t);
  const ports = await available();
  const profiles = path.join(dir, "profiles.json");
  const voices = {};
  for (const role of ["female_lively", "male_host"]) {
    const file = path.join(ROOT, "artifacts/mc-two-01", role + ".f32");
    const sha256 = require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    voices[role] = { file, sha256 };
  }
  voices.female_lively.steps = 1;
  fs.writeFileSync(profiles, JSON.stringify(voices));
  await launch(ports, fixture(t), [...meanArgs, "--profiles", profiles], async info => {
    const health = await (await fetch(local(ports[2]) + "/health", { signal: AbortSignal.timeout(4000) })).json();
    assert.deepEqual(info.voice.steps, { female_lively: 1, male_host: 2 });
    assert.deepEqual(health.steps, info.voice.steps);
    assert.deepEqual(health.profileRevisions, info.voice.profileRevisions);
  });
});

test("default LLVC launcher health without Studio", { skip: !integration }, async t => {
  const ports = await available();
  await launch(ports, fixture(t), ["--no-studio"], async info => {
    const health = await (await fetch(local(ports[2]) + "/health", { signal: AbortSignal.timeout(4000) })).json();
    assert.equal(info.voice.engine, "llvc");
    assert.equal(health.engine, "LLVC");
    assert.equal(health.provider, "CPUExecutionProvider");
    assert.equal(health.blockSize, 416);
    assert.equal(health.referenceGraphSha256, info.voice.referenceGraphSha256);
  });
});

test("synthetic RVC CUDA launcher health", { skip: !integration }, async t => {
  if (!cudaAvailable()) return t.skip("Local CUDA required");
  const dir = fixture(t);
  const ports = await available();
  const model = spawnSync(voicePython, ["-B", "-c",
    "from server.scripts.test_gpu_live_voice import onnx_fixture; import sys; " +
    "sys.stdout.buffer.write(onnx_fixture([('pcm', [1, 4160])], 'audio', [1, 4160], 'Sigmoid'))"],
    { ...cwd, timeout: 10000 });
  assert.equal(model.status, 0, model.stderr.toString());
  fs.writeFileSync(path.join(dir, "stream.onnx"), model.stdout);
  const sha256 = require("node:crypto").createHash("sha256").update(model.stdout).digest("hex");
  const manifest = path.join(dir, "profiles.json");
  fs.writeFileSync(manifest, JSON.stringify({ male_host: { file: "stream.onnx", sha256, blockSize: 1600 } }));
  await launch(ports, fixture(t), ["--no-studio", "--voice-engine", "rvc-cuda", "--profiles", manifest], async info => {
    const health = await (await fetch(local(ports[2]) + "/health", { signal: AbortSignal.timeout(4000) })).json();
    assert.equal(health.engine, "RVC");
    assert.equal(health.provider, "CUDAExecutionProvider");
    assert.equal(health.blockSize, 1600);
    assert.equal(health.tuning.male_host.pitchShift, 7);
    assert.deepEqual(health.profileRevisions, info.voice.profileRevisions);
  });
});



test("PowerShell rejects network, device and URI mirror arguments", windowsOnly, () => {
  for (const value of [String.raw`\\server\share\usb`, String.raw`\\?\C:\usb`, "file://server/share"]) {
    const res = spawnSync("powershell.exe", ["-NoProfile", "-File", PS, "-MirrorDir", value, "-CheckOnly"],
      { ...cwd, encoding: "utf8", timeout: 10000 });
    assert.ifError(res.error);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Use local paths only/i);
  }
});

test("launcher rejects disguised UNC, URI and NUL paths before resolution", () => {
  for (const key of ["--data-dir", "--mirror-dir"]) {
    assert.match(invoke([key, String.raw` \\server\share`, "--check-only"]).reason, /Use local paths only/i);
  }
  for (const mirrorDir of [" //server/share", " x+1.2-z://server/share", "a\0b", String.raw`\\?\C:\usb`]) {
    assert.throws(() => require(ENTRY).verifyMirror({ mirrorDir }), /Use local paths only|Invalid --mirror-dir/);
  }
});

test("mirror preflight checks writable ancestors and state without creating files", t => {
  const root = fixture(t);
  const mirrorDir = path.join(root, "missing", "mirror");
  const verify = () => require(ENTRY).verifyMirror({ mirrorDir });
  assert.deepEqual(verify(), { path: mirrorDir, exists: false, writable: true });
  assert.deepEqual(fs.readdirSync(root), []);
  fs.mkdirSync(mirrorDir, { recursive: true });
  assert.deepEqual(verify(), { path: mirrorDir, exists: true, writable: true });
  assert.deepEqual(fs.readdirSync(mirrorDir), []);
  const state = path.join(mirrorDir, "state.json");
  fs.writeFileSync(state, "{}");
  assert.equal(verify().writable, true);
  fs.chmodSync(state, 0o444);
  try {
    assert.throws(verify, /not writable/i);
  } finally {
    fs.chmodSync(state, 0o666);
  }
});

test("mirror preflight rejects links at the root, ancestor and state.json", t => {
  const root = fixture(t);
  const dest = path.join(root, "dest");
  const link = path.join(root, "link");
  fs.mkdirSync(dest);
  fs.symlinkSync(dest, link, "junction");
  for (const mirrorDir of [link, path.join(link, "nested")]) {
    assert.throws(() => require(ENTRY).verifyMirror({ mirrorDir }), { code: "INVALID_MIRROR_PATH", reason: /symlinks or junctions/ });
  }
  const target = path.join(root, "target");
  fs.writeFileSync(target, "{}");
  const state = path.join(dest, "state.json");
  try { fs.symlinkSync(target, state, "file"); }
  catch (err) {
    if (process.platform !== "win32" || err.code !== "EPERM") throw err;
    // Junctions exercise the same link check without Windows developer mode.
    fs.symlinkSync(fs.mkdtempSync(path.join(root, "other-")), state, "junction");
  }
  assert.throws(() => require(ENTRY).verifyMirror({ mirrorDir: dest }), /regular file, not a link/i);
});

test("offline environment strips mixed-case proxies without changing CUDA cache or input", () => {
  const { buildChildEnv } = require(ENTRY);
  const keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "Ftp_Proxy",
    "GIT_HTTP_PROXY", "NPM_CONFIG_PROXY", "npm_config_https_proxy", "NODE_USE_ENV_PROXY"];
  const base = Object.freeze({ ...Object.fromEntries(keys.map(k => [k, "proxy"])),
    NO_PROXY: "example.org", CUDA_CACHE_DISABLE: "0", Agent_Driver_Allow_Lan: "1" });
  const env = buildChildEnv(base, { offline: true });
  for (const key of keys) assert.ok(!Object.hasOwn(env, key));
  for (const key of ["MC_OFFLINE", "HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE",
    "HF_HUB_DISABLE_TELEMETRY", "DO_NOT_TRACK", "PIP_NO_INDEX"]) assert.equal(env[key], "1");
  assert.equal(env.NO_PROXY, "127.0.0.1,localhost,::1");
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.AGENT_DRIVER_ALLOW_LAN, "0");
  assert.equal(env.CUDA_CACHE_DISABLE, "0");
  assert.equal(buildChildEnv({}, { offline: true }).CUDA_CACHE_DISABLE, undefined);
  assert.equal(buildChildEnv(base).no_proxy, env.NO_PROXY + ",example.org");
  assert.equal(buildChildEnv(base).HTTP_PROXY, "proxy");
});

test("offline service passes sanitized environment into a live process", async t => {
  const { service, closeChildren } = require(ENTRY);
  const children = [];
  t.after(() => closeChildren(children));
  const proxy = "http://127.0.0.1:7890";
  const script = `const { HTTP_PROXY, https_proxy, HF_HUB_OFFLINE, MC_OFFLINE } = process.env;
    console.log(JSON.stringify({ ready: true, HTTP_PROXY, https_proxy, HF_HUB_OFFLINE, MC_OFFLINE }));
    process.stdin.resume();`;
  const ready = await service("stub", process.execPath, ["-e", script], ROOT, children,
    { offline: true, env: { ...process.env, HTTP_PROXY: proxy, https_proxy: proxy } });
  assert.deepEqual(ready, { ready: true, HF_HUB_OFFLINE: "1", MC_OFFLINE: "1" });
});




test("Studio pins the custom lottery port through offline child startup", async t => {
  const { buildStudioEnv, startDependencies, service, closeChildren } = require(ENTRY);
  const base = Object.freeze({
    vite_stage_allowed_origins: "https://stale.invalid", VITE_STAGE_PARENT_ORIGIN: "http://localhost:18888",
    vite_stage_allowed_ports: "18888", VITE_STAGE_PARENT_PORT: "18888", KEEP: "yes"
  });
  const expected = {
    VITE_STAGE_ALLOWED_ORIGINS: "http://127.0.0.1:18889,http://localhost:18889",
    VITE_STAGE_ALLOWED_PORTS: "18889", VITE_STAGE_PARENT_PORT: "18889"
  };
  assert.deepEqual(buildStudioEnv(base, 18889), { KEEP: "yes", ...expected });
  for (const port of [0, 65536, 1.5, "18889", undefined]) {
    assert.deepEqual(buildStudioEnv(base, port), { KEEP: "yes" });
  }

  const children = [];
  t.after(() => closeChildren(children));
  const rig = Buffer.from("stub");
  const sha256 = require("node:crypto").createHash("sha256").update(rig).digest("hex");
  const config = { studio: true, studioDir: ROOT, studioPort: 5173, lotteryPort: 18889, offline: true };
  const details = { studio: { viteCacheName: "stub", vite: "test", sha256 } };
  const script = `
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(VITE_STAGE_(ALLOWED_ORIGINS|PARENT_ORIGIN|ALLOWED_PORTS|PARENT_PORT)|HTTP_PROXY|MC_OFFLINE|AGENT_DRIVER_ALLOW_LAN)$/i.test(key)));
    console.log(JSON.stringify({ ready: true, port: 5173, engine: "Vite", version: "test", env }));
    process.stdin.resume();`;
  let observed;
  await startDependencies(config, details, children, new AbortController().signal, {
    buildRoot: fixture(t),
    async spawnService(label, exe, args, dir, list, opts) {
      assert.equal(label, "Studio");
      assert.equal(opts.offline, true);
      for (const [key, value] of Object.entries(expected)) assert.equal(opts.env[key], value);
      assert.equal(opts.env.VITE_STAGE_PARENT_ORIGIN, undefined);
      const env = { ...opts.env, HTTP_PROXY: "http://127.0.0.1:7890" };
      const ready = await service(label, exe, ["-e", script], dir, list, { ...opts, env, startupTimeoutMs: 5000 });
      observed = ready.env;
      return ready;
    },
    fetchCheck(port, route) {
      if (route === "/api/agent/status") {
        return { ok: true, clients: [], connectedClients: 0, primaryClientId: null, queueLength: 0 };
      }
      return rig;
    }
  });
  assert.deepEqual(observed, { ...expected, MC_OFFLINE: "1", AGENT_DRIVER_ALLOW_LAN: "0" });
});

for (const abort of [false, true]) {
  test(abort ? "abort while Studio starts closes the process before fetch or Voice"
    : "Studio status failure closes the ready process before rejection", async t => {
    const { service, startDependencies, closeChildren } = require(ENTRY);
    const children = [], calls = [], unhandled = [];
    const stop = new AbortController();
    const onError = err => unhandled.push(err);
    process.on("unhandledRejection", onError);
    t.after(async () => {
      process.off("unhandledRejection", onError);
      await closeChildren(children);
    });
    const buildRoot = fixture(t);
    const c = { studio: true, voice: true, studioPort: 5173, studioDir: ROOT, offline: true };
    const details = { studio: { viteCacheName: "stub", vite: "test" }, voice: {} };
    const script = `require("fs").writeFileSync("pid", String(process.pid));
      process.stdin.resume();
      if (!${abort}) console.log(JSON.stringify({ ready: true, engine: "Vite", port: 5173, version: "test" }));`;
    const pending = startDependencies(c, details, children, stop.signal, {
      buildRoot,
      spawnService(label, exe, args, dir, list, opts) {
        calls.push(label);
        assert.equal(label, "Studio");
        assert.equal(opts.signal, stop.signal);
        assert.equal(opts.offline, true);
        const ready = service(label, exe, ["-e", script], buildRoot, list, { ...opts, startupTimeoutMs: 5000 });
        if (abort) stop.abort();
        return ready;
      },
      fetchCheck(port, route) {
        calls.push(route);
        assert.ok(children[0].running());
        throw new Error("status failed");
      }
    });
    await assert.rejects(pending, abort ? { reason: "Studio startup aborted", aborted: true } : /status failed/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, abort ? ["Studio"] : ["Studio", "/api/agent/status"]);
    assert.equal(children[0].running(), false);
    const pid = Number(fs.readFileSync(path.join(buildRoot, "pid"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual(unhandled, []);
  });
}

test("CUDA probe diagnostics are private and propagate through MeanVC2 and torch offline probes", () => {
  const { classifyCudaProbeFailure, probeInference, gpuProfiles, voiceInfo } = require(ENTRY);
  const provider = "CUDAExecutionProvider";
  const versions = Object.fromEntries(fs.readFileSync(path.join(path.dirname(ENTRY), "requirements-voice-gpu.txt"), "utf8")
    .split(/\r?\n/).filter(line => line.includes("==")).map(line => line.split("==")));
  const manifest = { blockSizes: { male_host: 640 }, stepsByVoice: { male_host: 1 },
    tuning: { male_host: { format: "rvc-pth-v2" } } };
  const imports = { importsOk: true, versions, providers: [provider], cudnnAvailable: true };
  const config = { offline: true, python: process.execPath };
  for (const [failure, code, hint] of [
    [{ stderr: String.raw`C:\Users\secret\venv\torch.py sm_120: no kernel image` }, "CUDA_KERNEL_INCOMPATIBLE", /sm_120.*cu128/],
    [{ error: { code: "ETIMEDOUT" } }, "CUDA_PROBE_TIMEOUT", /PTX JIT.*ComputeCache/],
    [{ stderr: "cudnn64_9.dll not found" }, "CUDA_LIBRARY_MISSING", /DLLs/],
    [{ stderr: "CUDA driver version is insufficient" }, "CUDA_DRIVER_OR_DEVICE", /nvidia-smi/],
    [{ stderr: "CUDA out of memory" }, "CUDA_OUT_OF_MEMORY", /out of memory/],
    [{ stderr: "secret" }, "CUDA_PROBE_FAILED", /preflight probe failed/],
    [{ stdout: "" }, null, /probe failed/]
  ]) {
    const res = { status: 1, ...failure };
    const diagnostic = classifyCudaProbeFailure(res);
    if (code) {
      assert.equal(diagnostic.code, code);
      assert.match(diagnostic.hint, hint);
      assert.doesNotMatch(JSON.stringify(diagnostic), /secret|Users|torch\.py/);
    } else assert.equal(diagnostic, null);
    assert.deepEqual(probeInference("python.exe", provider, () => res),
      { provider, ok: false, providers: [], ...(diagnostic ? { diagnostic } : {}) });
    function sequence(...values) {
      return (_, args, opts) => {
        assert.equal(opts.env.MC_OFFLINE, "1");
        assert.equal(opts.env.HTTP_PROXY, undefined);
        const value = values.shift();
        assert.equal(opts.env.CUDA_CACHE_DISABLE, value === manifest ? "1" : process.env.CUDA_CACHE_DISABLE);
        return value ? { status: 0, stdout: JSON.stringify(value) } : res;
      };
    }
    assert.throws(() => gpuProfiles({ ...config, voiceEngine: "rvc-cuda" }, sequence(manifest)), hint);
    assert.throws(() => voiceInfo({ ...config, voiceEngine: "meanvc2-cuda" }, sequence(manifest, imports)), hint);
  }
});
