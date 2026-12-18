const test = require("node:test");
const assert = require("node:assert/strict");
const { createDirector } = require("./mcDirector");
const { createStageChannel } = require("./stageChannel");
const show = require("./showController");

const leaseMs = 1000;
const cue = { kind: "insert", text: "Ready", silent: true };
const rejected = { ok: false, primary: false };

function setup(t) {
  let now = 100;
  const timeouts = new Set();
  const intervals = new Set();
  const counts = { created: 0, changed: 0, lost: 0, emitted: 0 };
  for (const [kind, handles] of [["Timeout", timeouts], ["Interval", intervals]]) {
    t.mock.method(globalThis, "set" + kind, (fn, ms) => {
      const handle = { fn, ms, due: now + ms, unref() {} };
      handles.add(handle);
      counts.created++;
      assert.ok(timeouts.size <= 4);
      assert.ok(intervals.size <= 1);
      return handle;
    });
    t.mock.method(globalThis, "clear" + kind, handle => handles.delete(handle));
  }
  function tick(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timeouts, ...intervals].sort((a, b) => a.due - b.due)[0];
      if (!next || next.due > end) break;
      now = next.due;
      if (!timeouts.delete(next)) next.due += next.ms;
      next.fn();
    }
    now = end;
  }
  const changed = () => { counts.changed++; };
  let last;
  const channel = createStageChannel({
    now: () => now, leaseMs, changed,
    emit(name, message) {
      assert.equal(name, "mc");
      counts.emitted++;
      last = message;
    },
    onLost(reason) { counts.lost++; director.lost(reason); }
  });
  const sections = [{ sectionId: "service", title: "Service", perPage: 6,
    winners: [{ winnerId: "w1", name: "Lee", department: "Test" }] }];
  let state = show.presentAwardSection(show.createDefaultShowState(), sections,
    { sectionId: "service", skipCover: true }).showState;
  const director = createDirector({
    channel, changed, getShow: () => state, setShow: next => { state = next; },
    getAwards: () => sections
  });
  t.after(() => { director.close(); channel.close(); });
  function message(type) {
    assert.equal(last.type, type);
    return last;
  }
  const report = (event, { cueId, seq }) => director.report({ event, cueId, seq });
  const control = (action, fields) => director.control({ action, ...fields });
  return { channel, director, timeouts, intervals, counts, tick, message, report, control };
}

for (const phase of ["guard", "gap", "starting", "returning", "panic"]) {
  test("L09: close during " + phase + " fences late calls and timers", async t => {
    const { channel, director, timeouts, intervals, counts, tick, message, report, control } = setup(t);
    channel.presence({ stageId: "A", stats: { audioReady: true } });
    assert.ok((await director.speak(cue)).ok);
    const play = message("play");
    assert.ok(report("started", play));
    if (phase === "guard") {
      assert.ok((await director.speak({ ...cue, text: "Next" })).waiting);
    } else if (phase === "gap") {
      assert.ok(report("ended", play));
    } else if (phase === "panic") {
      assert.ok(control("panic-hide").ok);
    } else {
      assert.ok(control("takeover").waiting);
      assert.ok(report("ended", play));
      assert.equal(director.view().live, "starting");
      if (phase === "returning") {
        assert.ok(report("live-started", message("live-start")));
        assert.ok(control("return").ok);
        assert.equal(director.view().live, "returning");
      }
    }
    assert.equal(timeouts.size, 1);
    assert.equal(intervals.size, 1);
    const before = { ...counts };
    director.close();
    assert.equal(timeouts.size, 0);
    const frozen = director.view();
    assert.equal(frozen.active, null);
    assert.equal(frozen.queued, "");
    assert.equal(frozen.live, "off");
    assert.equal(director.handoffPending(), false);
    // Keep a real owner long enough to catch a late stop even if send is fenced on close.
    director.stop("late", { panic: true });
    assert.deepEqual(counts, before);
    channel.close();
    assert.equal(intervals.size, 0);
    director.stop("late", { panic: true });
    for (const action of ["panic-hide", "takeover", "return"]) {
      assert.deepEqual(control(action), { ok: false, error: "主持服務已關閉" });
    }
    assert.equal(report("started", play), false);
    assert.equal((await director.speak(cue)).ok, false);
    director.lost("offline");
    director.page();
    director.exitAward();
    director.round("started", { roundId: "late" });
    director.observeOutput({ receivedSeq: 100 });
    assert.equal(director.onVoid(cue), undefined);
    assert.equal(director.reconcilePackRoles(), false);
    assert.deepEqual(channel.presence({ stageId: "A" }), rejected);
    const seq = channel.send("play", {});
    assert.equal(channel.send("play"), seq);
    tick(20000);
    assert.equal(channel.owns("A"), false);
    assert.equal(channel.view().connected, false);
    assert.equal(channel.view().lastSeen, null);
    assert.equal(channel.view().audioReady, undefined);
    director.close();
    channel.close();
    assert.deepEqual(director.view(), frozen);
    assert.deepEqual(counts, before);
    assert.equal(timeouts.size, 0);
    assert.equal(intervals.size, 0);
  });
}

test("disconnected panic immediately drops its mute deadline", t => {
  const { channel, director, control, timeouts } = setup(t);
  assert.equal(channel.view().connected, false);
  assert.ok(control("panic-hide").ok);
  assert.equal(director.view().mute, "unknown");
  assert.equal(timeouts.size, 0);
});

test("invalid presence and secondary release leave the owner unchanged", t => {
  const { channel, counts } = setup(t);
  channel.presence({ stageId: "A" });
  const before = channel.view();
  const callbacks = { ...counts };
  for (const input of [null, undefined, 42, {}, { stageId: "../bad" }, { stageId: "a".repeat(91) }]) {
    assert.deepEqual(channel.presence(input), rejected);
  }
  assert.deepEqual(channel.presence({ stageId: "B", release: true }), { ok: true, primary: false });
  assert.ok(channel.owns("A"));
  assert.deepEqual(channel.view(), before);
  assert.deepEqual(counts, callbacks);
});

test("200 award, mic, panic and restore cycles across 201 exclusive leases", async t => {
  const { director, channel, control, report, message, counts, tick, timeouts, intervals } = setup(t);
  const devices = Array.from({ length: 80 }, (_, i) => ({ id: String(i), kind: "audioinput" }));
  function claim(stageId, id) {
    const lease = channel.presence({ stageId, stats: { devices } });
    assert.ok(lease.primary);
    assert.equal(lease.leaseId, id);
    assert.equal(channel.view().devices.length, 48);
  }
  let owner = "stage-A", other = "stage-B";
  let previousPanic = null;
  claim(owner, 1);
  for (let i = 1; i <= 200; i++) {
    const revision = channel.view().revision;
    for (const options of [{}, { preview: true }, { claim: false }, { release: true }]) {
      assert.equal(channel.presence({ stageId: other, ...options }).primary, false);
      assert.ok(channel.owns(owner));
      assert.equal(channel.owns(other), false);
      assert.equal(channel.view().revision, revision);
    }
    director.page({ displayOnly: true });
    assert.equal(director.view().progress.total, 1);
    assert.ok((await director.speak(cue)).ok);
    const play = message("play");
    assert.equal(play.stageId, owner);
    assert.ok(report("started", play));
    const stale = director.view().playbackRevision;
    assert.ok(control("takeover", { expectedPlaybackRevision: stale }).waiting);
    assert.ok(report("ended", play));
    assert.ok(report("live-started", message("live-start")));
    assert.equal(control("return", { expectedPlaybackRevision: stale }).ok, false);
    assert.ok(control("return", { expectedPlaybackRevision: director.view().playbackRevision }).ok);
    assert.equal(director.view().live, "returning");
    assert.ok(control("panic-hide").ok);
    const stop = message("stop");
    assert.ok(stop.panic);
    assert.equal(director.view().mute, "pending");
    assert.equal(control("restore", { panicRevision: previousPanic }).ok, false);
    previousPanic = director.view().panicRevision;
    assert.ok(control("restore", { panicRevision: previousPanic }).ok);
    assert.equal(control("takeover", { expectedPlaybackRevision: stale }).ok, false);
    assert.equal(report("muted", stop), false);
    assert.equal(report("ended", play), false);
    assert.equal(director.view().mute, "idle");
    assert.equal(timeouts.size, 0);
    assert.equal(intervals.size, 1);
    if (i % 2) {
      channel.presence({ stageId: owner, release: true });
    } else {
      tick(leaseMs - 1);
      assert.ok(channel.owns(owner));
      tick(1);
    }
    assert.equal(counts.lost, i);
    assert.equal(channel.owns(owner), false);
    assert.equal(channel.presence({ stageId: other, preview: true }).primary, false);
    assert.equal(channel.presence({ stageId: other, claim: false }).primary, false);
    [owner, other] = [other, owner];
    claim(owner, i + 1);
  }
  director.close();
  channel.close();
  assert.equal(timeouts.size, 0);
  assert.equal(intervals.size, 0);
});
