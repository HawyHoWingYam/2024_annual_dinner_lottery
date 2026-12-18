// Standalone fixture. Only a fresh directory directly under os.tmpdir() may
// become a show. No working-copy names, videos, results or voices are read.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createApp } = require("../server/server");
const buildFixturePack = require("../server/testing/buildFixturePack");
const csv = require("../server/csvData");
const speech = require("../server/speechPlan");

function writeFixture(dataDir) {
  fs.mkdirSync(dataDir);
  fs.mkdirSync(path.join(dataDir, "videos"));
  const participants = ["ticket_no,participant_id,name,department,group,role,eligible"];
  const awards = ["section_id,section_title,subtitle,name,department,note,per_page,video_file,winner_id,pronunciation"];
  const names = ["小青", "天天", "阿星", "樂樂", "天天", "米米", "河馬", "阿月", "可可", "豆豆", "夏天", "Moon"];
  for (let i = 0; i < 32; i++) {
    const name = names[i] || "示例" + i;
    const dept = i === 8 ? "跨區市場營運及品牌體驗測試部" : "測試" + (i + 1) + "組";
    participants.push(["T" + i, "ID" + i, name, dept, "DEMO", "FT", "Y"].join(","));
    if (i < 12) awards.push(["A1", "同行十二年", "一齊出發", name, dept, "第" + (i + 1) + "位", 10, "demo.webm",
      "PRIVATE-" + i, i === 10 ? "夏田" : ""].join(","));
  }
  for (const count of [1, 2, 5]) {
    for (let i = 0; i < count; i++) {
      awards.push(["B" + count, "Grand Hyatt 限定紀念", "Small World", names[i], "活動策劃部", "同心同行",
        count, count === 2 ? "absent.mp4" : "", "NAME-" + count + "-" + i, ""].join(","));
    }
  }
  const prizes = [
    "prize_id,label,item_name,sub_items,tier,count,draw_count",
    "P1,壓軸,Grand Hyatt 週末體驗,,Grand,1,1",
    "P2,限定,Small World 系列禮盒,,Small,1,1",
    "P3,同心,雙人下午茶禮券,Small World,Small,10,10"
  ];
  const pool_quotas = ["pool,group,role,winner_quota,allowed_tiers", "Demo,DEMO,FT,12,Small|Grand"];
  for (const [kind, lines] of Object.entries({ participants, awards, prizes, pool_quotas })) {
    fs.writeFileSync(path.join(dataDir, kind + ".csv"), "\ufeff" + lines.join("\r\n") + "\r\n", {flag:"wx"});
  }
}

function wholePack(extra, automatic) {
  const packs = require("../server/testing/demoWhole");
  if (automatic) return {version:packs.AUTO_VERSION, install:packs.installDemoAutomatic};
  return extra ? { version: packs.EXTRA_VERSION, install: packs.installDemoExtra } :
    { version: packs.VERSION, install: packs.installDemoWhole };
}

function checkVoiceLibrary(root, {demoVoices = false, demoWhole = false, demoExtra = false, demoAuto = false} = {}) {
  assert(!demoAuto || demoExtra, "Automatic playback requires the extended rehearsal");
  assert(!demoExtra || demoWhole, "Extended playback requires the whole-phrase rehearsal");
  const marker = path.join(root, "demo-voices");
  const packs = path.join(root, "data/audio_cache/packs");
  const mismatch = "Start a new rehearsal to change its voice library";
  assert(!demoWhole || demoVoices, "Whole-phrase playback needs the matching synthetic demo");
  assert.equal(fs.existsSync(marker), demoVoices, mismatch);
  if (!demoVoices) {
    if (fs.existsSync(packs)) assert(!fs.readdirSync(packs).some(name => name.startsWith("roles-demo-")), mismatch);
    return;
  }
  const VERSION = demoWhole ? wholePack(demoExtra,demoAuto).version : require("../server/testing/demoSpeech").VERSION;
  assert(fs.lstatSync(marker).isFile() && fs.readFileSync(marker, "utf8") === VERSION, mismatch);
  // The marker, selected pack and actual directory must all name the same
  // isolated library. A stale pointer must never turn a resume into a swap.
  assert.deepEqual(fs.readdirSync(packs).filter(name => name.startsWith("roles-")), ["roles-" + VERSION], mismatch);
  const { active, previous } = JSON.parse(fs.readFileSync(path.join(packs, "roles.json"), "utf8"));
  assert(!previous && active?.version === VERSION, mismatch);
  const bytes = fs.readFileSync(path.join(packs, "roles-" + VERSION, "manifest.json"));
  assert.equal(speech.digest(bytes), active.hash, mismatch);
  const manifest = JSON.parse(bytes);
  assert(manifest.synthetic === true && manifest.version === VERSION && manifest.channel === "roles", mismatch);
}

const comparable = p => process.platform === "win32" ? p.toLowerCase() : p;

function assertContainedPath(realRoot, targetPath, { kind, required = false }) {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry:false });
  if (!stat && !required) return;
  assert(stat, "Missing fixture path: " + targetPath);
  assert(!stat.isSymbolicLink(), "Linked fixture path: " + targetPath);
  assert(kind === "dir" ? stat.isDirectory() : stat.isFile(), "Invalid fixture type: " + targetPath);
  const target = comparable(fs.realpathSync.native(targetPath));
  const rel = path.relative(comparable(realRoot), target);
  assert(rel && !rel.startsWith("..") && !path.isAbsolute(rel), target);
  const repo = fs.realpathSync.native(path.resolve(__dirname, ".."));
  for (const dir of [repo, path.join(repo, "server/data"), path.join(repo, "server/cache")]) {
    const base = comparable(fs.existsSync(dir) ? fs.realpathSync.native(dir) : dir);
    const delta = path.relative(base, target);
    assert(path.isAbsolute(delta) || delta === ".." || delta.startsWith(".." + path.sep), target);
  }
}

function registerShutdown(app, server) {
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), 4000).unref();
    try {
      await app.closeWatcher();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    } catch (error) { console.error(error); }
    process.exit(0);
  }
  process.stdin.once("data", shutdown);
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  process.stdin.resume();
}

async function prepareFixture(folder, {demoVoices = false, demoBackup = false, demoWhole = false, demoExtra = false, demoAuto = false} = {}) {
  assert(!demoAuto || demoExtra, "Automatic playback requires the extended rehearsal");
  assert(!demoExtra || demoWhole, "Extended playback requires the whole-phrase rehearsal");
  assert(!demoBackup || demoVoices, "Spoken backup needs the matching synthetic demo");
  assert(!demoWhole || demoVoices, "Whole-phrase playback needs the matching synthetic demo");
  const root = path.resolve(os.tmpdir(), path.basename(folder));
  const realRoot = fs.realpathSync.native(root);
  assert.equal(comparable(path.dirname(realRoot)), comparable(fs.realpathSync.native(os.tmpdir())));
  assert.equal(comparable(realRoot), comparable(fs.realpathSync.native(folder)));
  assert(!fs.lstatSync(folder).isSymbolicLink());
  assert.match(path.basename(root), /^mc-e2e-[\w-]+$/);
  assert(!fs.lstatSync(root).isSymbolicLink());
  const dataDir = path.join(root, "data");
  const cacheDir = path.join(root, "results");
  const demoMarker = path.join(root, "demo-voices");
  const backupMarker = path.join(root, "demo-backup");
  const marker = path.join(root, "synthetic.only");
  const resumed = !!fs.lstatSync(marker, { throwIfNoEntry:false });
  if (!resumed) {
    assert.deepEqual(fs.readdirSync(root), []);
    fs.writeFileSync(path.join(root, "synthetic.only"), "isolated", {flag:"wx"});
    writeFixture(dataDir);
    const data = csv.loadDataFiles(dataDir);
    const award = csv.loadAwardsFile(dataDir);
    assert.deepEqual(data.allErrors, []);
    assert.deepEqual(award.errors, []);
    const base = {
      cacheDir:path.join(dataDir, "audio_cache"),
      awardsSections:award.sections, prizes:data.prizes, voiceIds:Object.keys(speech.VOICE_PROFILES)
    };
    const roles = base.voiceIds.flatMap(voiceId => [
      { voiceId }, { voiceId, personality:"warm", emotion:"happy" },
      { voiceId, personality:"lively", emotion:"happy" },
      { voiceId, personality:"warm", emotion:"neutral" }
    ]);
    if (demoBackup) {
      // Never mix the tone and speech backups, even in the inactive slot.
      const backup = require("../server/testing/demoBackup");
      fs.mkdirSync(base.cacheDir, {recursive:true});
      fs.writeFileSync(path.join(base.cacheDir, ".synthetic-testing"), "synthetic", {flag:"wx"});
      await backup.installDemoBackup(base.cacheDir, base);
      fs.writeFileSync(backupMarker, backup.VERSION, {flag:"wx"});
    } else {
      await buildFixturePack(base);
    }
    if (demoWhole) {
      const { install, version } = wholePack(demoExtra,demoAuto);
      await install(base.cacheDir, base, path.resolve(__dirname, "../artifacts", version));
      fs.writeFileSync(demoMarker, version, {flag:"wx"});
    } else if (demoVoices) {
      const { installDemo, VERSION } = require("../server/testing/demoSpeech");
      await installDemo(base.cacheDir, base, path.resolve(__dirname, "../artifacts", VERSION));
      fs.writeFileSync(demoMarker, VERSION, {flag:"wx"});
    } else {
      await buildFixturePack({...base, roles, edgeOnly:false});
    }
  }
  assertContainedPath(realRoot, marker, {kind:"file", required:true});
  assert.equal(fs.readFileSync(marker, "utf8"), "isolated");
  for (const file of [demoMarker, backupMarker]) assertContainedPath(realRoot, file, {kind:"file"});
  assertContainedPath(realRoot, dataDir, {kind:"dir", required:true});
  assertContainedPath(realRoot, cacheDir, {kind:"dir"});
  for (const name of ["videos", "audio_cache"]) {
    assertContainedPath(realRoot, path.join(dataDir, name), {kind:"dir"});
  }
  assertContainedPath(realRoot, path.join(dataDir, "audio_cache", "packs"), {kind:"dir"});
  for (const name of ["participants.csv", "awards.csv", "prizes.csv", "pool_quotas.csv"]) {
    assertContainedPath(realRoot, path.join(dataDir, name), {kind:"file"});
  }
  for (const name of ["state.json", "lottery_results.csv"]) {
    assertContainedPath(realRoot, path.join(cacheDir, name), {kind:"file"});
  }
  if (resumed) {
    assert.equal(demoBackup, fs.existsSync(backupMarker), "Start a new rehearsal to change its backup library");
    if (demoBackup) assert.equal(fs.readFileSync(backupMarker, "utf8"), require("../server/testing/demoBackup").VERSION);
  }
  checkVoiceLibrary(root, {demoVoices, demoWhole, demoExtra, demoAuto});
  return { dataDir, cacheDir };
}

async function boot() {
  const [folder, dist, port, studioPort, vcPort, inference = "cpu", suite] = process.argv.slice(2);
  assert.equal(fs.existsSync(path.join(dist, "mc-voice-worklet.js")), true);
  const recordExtra = suite === "showcase-extra";
  const automatic = suite === "automatic";
  const whole = suite === "whole" || suite === "whole-extra" || recordExtra || automatic;
  const demoVoices = whole || ["demo","dress","crew"].includes(suite);
  const rehearsal = demoVoices ? {demoVoices, enableDevices:suite !== "demo" && !recordExtra && !automatic,
    ...(suite === "crew" || whole ? {demoBackup:true} : {}),
    ...(whole ? {demoWhole:true} : {}), ...(suite === "whole-extra" || recordExtra || automatic ? {demoExtra:true} : {}),
    ...(automatic ? {demoAuto:true} : {})} : null;
  const { dataDir, cacheDir } = await prepareFixture(folder, rehearsal || {});
  assert(["auto", "cpu"].includes(inference));
  process.env.MC_INFERENCE = inference;
  process.env.MC_NO_STUDIO = ["consistency","meter"].includes(suite) ? "1" : "0";
  process.env.MC_NO_VOICE = "0";
  process.env.MC_VOICE_PORT = String(Number(vcPort));
  const app = createApp({ dataDir, cacheDir, staticDir:dist, watchFiles:true,
    rehearsal,
    live2dStudioUrl: "http://127.0.0.1:" + Number(studioPort) });
  const server = app.listen(Number(port), "127.0.0.1", () => console.log("READY " + server.address().port));
  if (["soak", "landmarks", "dress", "meter"].includes(suite)) {
    // Isolated diagnostics only. Record arrival gaps and slow event-loop
    // turns so a renderer reset can be correlated with a lost lease.
    let last, pulse = Date.now();
    const clock = setInterval(() => {
      const ms = Date.now();
      if (ms - pulse > 750) console.log("LOOP", JSON.stringify({ms, interval:ms - pulse}));
      pulse = ms;
    }, 250);
    clock.unref();
    server.once("close", () => clearInterval(clock));
    server.prependListener("request", (req, res) => {
      if (req.url !== "/api/stage/presence") return;
      const at = Date.now();
      const gap = last == null ? null : at - last;
      last = at;
      res.once("finish", () => {
        const elapsed = Date.now() - at;
        if (gap == null || gap > 1500 || elapsed > 200 || res.statusCode !== 200)
          console.log("PRESENCE", JSON.stringify({at, gap, elapsed, status:res.statusCode}));
      });
    });
  }
  if (suite === "rig") {
    // Correlate the browser clock, intercepted request and actual arrival.
    // The fixture logs only timings and the acknowledgement fields.
    server.prependListener("request", (req, res) => {
      if (req.url !== "/api/stage/mc") return;
      const arrived = Date.now();
      res.once("finish", () => {
        const { event, cueId, seq } = req.body || {};
        console.log("REPORT", JSON.stringify({ arrived, sent: Date.now(), event, cueId, seq, status: res.statusCode }));
      });
    });
  }
  registerShutdown(app, server);
}
module.exports = { prepareFixture, checkVoiceLibrary, registerShutdown };
if (require.main === module) boot().catch(err => { console.error(err); process.exit(1); });
