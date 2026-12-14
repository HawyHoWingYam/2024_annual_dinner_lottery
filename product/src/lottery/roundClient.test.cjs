const test = require("node:test");
const assert = require("node:assert/strict");
const { createRoundClient, cancelStageReveal } = require("./roundClient.cjs");
const {
  STAGE_PHASES, createStageMachine, transitionPhase, receiveStageState, isOlderStageState,
  canStartDraw, canSelectPrize, formatNextDrawViewModel,
  resolveAvatarStageViewModel, getEffectiveAvatarStageState
} = require("./stageStateMachine.cjs");

const base = {
  version: 1, showSeq: 1, serverEpoch: 10, stageMode: "lottery", nextRoundId: "r1",
  nextPrize: { prizeId: "P1", nextDrawCount: 1, itemName: "禮物" },
  selectedPrizeId: "P1", healthOk: true, round: null,
  director: { revision: 1, noRig: false }, avatar: { enabled: true, online: true }
};
const pending = {
  ...base, version: 2, nextRoundId: "r2", drawBlocked: true,
  round: { roundId: "r1", attempt: 1, status: "pending" }
};
const started = { ...pending, showSeq: 2, round: { ...pending.round, status: "started" } };
const cards = { ...started, showSeq: 3, round: { ...started.round, revealedAt: "now" } };
const completed = { ...cards, showSeq: 4, drawBlocked: false, round: { ...cards.round, status: "completed" } };
const muted = { ...base, director: { revision: 2, noRig: true } };
test("stale control replies cannot undo a newer lease, device change or release", () => {
  const snapshot = (revision, lastSeen) => ({
    ...base, director: { ...base.director, stage: { revision, lastSeen } }
  });
  assert.equal(isOlderStageState(snapshot(2, 300), snapshot(2, 200)), true);
  assert.equal(isOlderStageState(snapshot(2, 300), snapshot(1, 301)), true);
  assert.equal(isOlderStageState(snapshot(2, 300), snapshot(3, null)), false);
  assert.equal(isOlderStageState(snapshot(3, null), snapshot(2, 300)), true);
  assert.equal(isOlderStageState(snapshot(3, null), { ...snapshot(1, 0), serverEpoch:11 }), false);
});
const details = round => ({
  ok: true, prize: { itemName: "禮物" }, winners: [{ name: "示例" }], round
});
const ack = state => ({ ok: true, round: state.round, state });
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function makeStage(options = {}) {
  const opened = [];
  const cancelled = [];
  const calls = [];
  const errors = [];
  const client = createRoundClient({
    stageId: "screen",
    isPrimary: () => true,
    onOpen: (prize, winners, ticket) => opened.push(ticket),
    onCancel: ticket => cancelled.push(ticket),
    onError: msg => errors.push(msg),
    ...options,
    fetchImpl: async (url, init) => {
      const action = init.body ? JSON.parse(init.body).status : "fetch";
      calls.push(action);
      if (options.fetchImpl) return options.fetchImpl(action, url);
      return response({
        fetch: details(pending.round), started: ack(started), revealed: ack(cards), completed: ack(completed)
      }[action]);
    }
  });
  return { client, opened, cancelled, calls, errors };
}

test("mask projected rig immediately and preserve new director state when current draw defers lottery fields", () => {
  let m = createStageMachine(base);
  const offline = { ...base, avatar: { enabled: true, online: false } };
  const changed = receiveStageState(m, offline);
  assert.equal(changed.applied, true);
  m = receiveStageState(changed.machine, base).machine;
  assert.equal(m.stageState.avatar.online, true);
  m = transitionPhase(m, STAGE_PHASES.DRAWING);
  m = receiveStageState(m, muted).machine;
  const displayOnly = getEffectiveAvatarStageState(m);
  assert.equal(displayOnly.director.noRig, true);
  const vm = resolveAvatarStageViewModel({ stageState: displayOnly });
  assert.equal(vm.visible, false);
  assert.equal(vm.shouldMountIframe, false);
  assert.equal(vm.pauseRender, true);
  assert.equal(receiveStageState(m, base).machine, m);
  const returned = cancelStageReveal(m);
  assert.equal(returned.phase, "standby");
  assert.equal(returned.stageState, muted);
  assert.equal(returned.pendingStageState, null);
});

test("snapshot gates block invalid settings and active rounds, reject old polls, accept server restart", () => {
  for (const s of [pending, started, cards, { ...base, healthOk: false }, { ...base, drawBlocked: true }]) {
    assert.equal(canStartDraw("standby", s), false);
    assert.equal(canSelectPrize("standby", s), false);
    assert.equal(formatNextDrawViewModel(s).drawDisabled, true);
  }
  let m = createStageMachine(completed);
  assert.equal(receiveStageState(m, pending).applied, false);
  const rebooted = { ...started, serverEpoch: 20, showSeq: 0, round: { ...started.round, status: "interrupted" } };
  m = receiveStageState(m, rebooted).machine;
  assert.equal(m.stageState, rebooted);
  assert.equal(receiveStageState(m, completed).machine, m);
});

test("admin request survives response loss and reload, and concurrent clicks share one request", async () => {
  const log = [];
  const stored = new Map();
  const options = {
    storage: { getItem: k => stored.get(k), setItem: (k, v) => stored.set(k, v), removeItem: k => stored.delete(k) },
    makeRequestId: () => "id-" + log.length,
    fetchImpl: async (url, init) => {
      log.push(JSON.parse(init.body));
      if (log.length === 1) throw new TypeError("lost response");
      return response({ ok: true, state: pending, replayed: true });
    }
  };
  const original = createRoundClient(options);
  const post = original.draw(base);
  assert.equal(original.draw(base), post);
  assert.equal(original.busy, true);
  assert.equal((await post).uncertain, true);
  const reloaded = createRoundClient(options);
  assert.deepEqual(reloaded.pendingRequest, log[0]);
  assert.equal((await reloaded.draw(base)).replayed, true);
  assert.deepEqual(log[0], log[1]);
  assert.equal(stored.size, 0);
  assert.equal(reloaded.pendingRequest, null);
  assert.equal((await reloaded.draw(base)).ok, false);
  assert.equal(log.length, 2);
});

test("a retry supplied with a newer completed snapshot cannot draw the next round", async () => {
  const posted = [];
  const client = createRoundClient({
    makeRequestId: () => "id-" + posted.length,
    fetchImpl: async (url, init) => {
      posted.push(JSON.parse(init.body));
      if (posted.length === 1) throw new TypeError("response lost");
      return response({ ok: true, state: completed, replayed: true });
    }
  });
  assert.equal((await client.draw(base)).uncertain, true);
  assert.equal((await client.draw(completed)).replayed, true);
  assert.deepEqual(posted[1], posted[0]);
  assert.equal(posted[1].roundId, "r1");
});

test("primary fetches one round after SSE/poll, waits for start ACK and sequences visible before completion", async () => {
  const startAck = deferred();
  const visibleAck = deferred();
  const f = makeStage({
    fetchImpl: async action => {
      if (action === "fetch") return response(details(pending.round));
      if (action === "started") return startAck.promise;
      if (action === "revealed") return visibleAck.promise;
      return response(ack(completed));
    }
  });
  const first = f.client.sync(pending);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.opened.length, 0);
  assert.equal(f.client.sync(pending), first);
  assert.deepEqual(f.calls, ["fetch", "started"]);
  startAck.resolve(response(ack(started)));
  await first;
  assert.equal(f.opened.length, 1);
  const ticket = f.client.activeTicket;
  assert.equal(ticket.attempt, 1);
  assert.equal(ticket.roundId, "r1");
  await f.client.sync(pending);
  const visible = ticket.visible();
  const finished = ticket.completed();
  assert.deepEqual(f.calls, ["fetch", "started", "revealed"]);
  visibleAck.resolve(response(ack(cards)));
  await Promise.all([visible, finished]);
  assert.equal(f.client.activeTicket, null);
  assert.deepEqual(f.calls, ["fetch", "started", "revealed", "completed"]);
  assert.equal(f.cancelled.length, 0);
  assert.equal(await ticket.visible(), false);
});

test("preview, interrupted and already started states never replay, pending can wait for a primary", async () => {
  let primary = false;
  const f = makeStage({ isPrimary: () => primary });
  await f.client.sync(pending);
  assert.equal(f.calls.length, 0);
  primary = true;
  await f.client.sync();
  assert.equal(f.opened.length, 1);
  primary = false;
  await f.client.sync(started);
  assert.equal(f.cancelled.length, 1);
  primary = true;
  await f.client.sync(started);
  assert.equal(f.opened.length, 1);
  const fresh = makeStage();
  await fresh.client.sync(started);
  await fresh.client.sync({ ...started, serverEpoch: 20, round: { ...started.round, status: "interrupted" } });
  await fresh.client.sync(pending);
  assert.equal(fresh.opened.length, 0);
  assert.equal(fresh.calls.length, 0);
});

test("manual redisplay fences off old callbacks, and losing a lease during fetch prevents start ACK", async () => {
  let attempt = 1;
  const f = makeStage({
    fetchImpl: async action => {
      const round = { ...pending.round, attempt };
      if (action === "fetch") return response(details(round));
      return response(ack({ ...started, showSeq: 2 * attempt, round: { ...round, status: "started" } }));
    }
  });
  await f.client.sync(pending);
  attempt++;
  await f.client.sync({ ...pending, showSeq: 3, round: { ...pending.round, attempt } });
  assert.equal(f.cancelled.length, 1);
  assert.equal(f.opened.length, 2);
  assert.equal(f.client.activeTicket.attempt, 2);
  assert.equal(await f.opened[0].visible(), false);
  assert.equal(await f.opened[0].completed(), false);
  const slow = deferred();
  const second = makeStage({ fetchImpl: () => slow.promise });
  const reading = second.client.sync(pending);
  second.client.cancel();
  slow.resolve(response(details(pending.round)));
  await reading;
  assert.deepEqual(second.calls, ["fetch"]);
  assert.equal(second.opened.length, 0);
});

test("a rejected draw applies the latest stage snapshot but never animates returned winners directly", async () => {
  let state;
  const f = makeStage({
    makeRequestId: () => "request",
    onState: latest => { state = latest; },
    fetchImpl: async () => response({ ok: false, state: started, error: "請核對" }, 409)
  });
  const result = await f.client.draw(base);
  assert.equal(result.ok, false);
  assert.equal(f.client.pendingRequest, null);
  assert.equal(state, started);
  assert.equal(f.opened.length, 0);
  assert.deepEqual(f.errors, ["請核對"]);
});
