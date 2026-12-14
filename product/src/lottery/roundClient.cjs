const { cancelStageReveal, isOlderStageState, isVideoFullscreenActive } = require("./stageStateMachine.cjs");

function requestKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function sameAttempt(round, other) {
  return Boolean(round && other && round.roundId === other.roundId && round.attempt === other.attempt);
}

function createRoundClient({
  stageId, isPrimary = () => false, canOpen = () => true,
  onOpen, onCancel = () => {}, onState, onRefresh = () => {}, onError = () => {},
  storageKey = stageId ? "lottery-stage" : "lottery-admin",
  storage, fetchImpl = (...args) => fetch(...args), makeRequestId = requestKey, timeoutMs = 6500
} = {}) {
  const key = storageKey + ":pending-draw";
  let latest = null;
  let active = null;
  let mutation = null;
  let pendingRequest = null;

  // A disconnected POST is ambiguous. Keep the exact body until a definitive
  // response or a fresh state establishes that this round has already passed.
  try {
    const cached = JSON.parse((storage || globalThis.sessionStorage)?.getItem(key) || "null");
    if (cached?.requestId && cached.roundId && cached.prizeId && Number.isSafeInteger(cached.expectedVersion)) {
      pendingRequest = cached;
    }
  } catch { /* Browser storage unavailable: keep retry state in memory. */ }

  function remember(body) {
    pendingRequest = body;
    try {
      const target = storage || globalThis.sessionStorage;
      if (body) target?.setItem(key, JSON.stringify(body));
      else target?.removeItem(key);
    } catch { /* See above. */ }
  }

  function cancel() {
    const job = active;
    active = null;
    if (job?.opened && !job.finished) onCancel(job.ticket);
  }

  function refresh() {
    Promise.resolve().then(onRefresh).catch(() => {});
  }

  async function request(url, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? { Accept: "application/json" } :
          { "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        signal: controller.signal
      });
      const data = await response.json();
      if (response.ok && data?.ok) return data;
      return {
        ok: false, code: data?.code, state: data?.state, uncertain: response.status >= 500 || !data,
        error: data?.error || "未能核對輪次，請聯絡控制台。"
      };
    } catch {
      return { ok: false, uncertain: true, error: "未收到確認，請先核對當前輪次。" };
    } finally {
      clearTimeout(timer);
    }
  }

  function observe(view) {
    if (!view || isOlderStageState(latest, view)) return;
    if (latest && view.serverEpoch !== latest.serverEpoch) cancel();
    latest = view;
    if (pendingRequest && (view.version > pendingRequest.expectedVersion ||
        view.round?.roundId === pendingRequest.roundId)) remember(null);
    if (active && (!isPrimary() || !sameAttempt(active.round, view.round) ||
        ["completed", "interrupted"].includes(view.round?.status))) cancel();
  }

  function applyServerState(view) {
    if (!view || isOlderStageState(latest, view)) return;
    observe(view);
    if (stageId && onState) onState(view);
  }

  function primary(job) {
    return active === job && isPrimary() && sameAttempt(latest?.round, job.round);
  }

  function ack(job, status) {
    return request(job.url + "/ack", { stageId, status, attempt: job.round.attempt });
  }

  // Serialize callbacks even if the fade completes before the cards ACK
  // returns. Retry lost ACKs on subsequent polls, never restart a timeline.
  function flush(job) {
    if (!primary(job) || !job.opened) return Promise.resolve(false);
    if (job.sending) return job.sending;
    if (!job.visible || (job.confirmed && !job.finished)) return Promise.resolve(true);
    job.sending = (async () => {
      for (const status of ["revealed", "completed"]) {
        if (!primary(job)) return false;
        if (!job.visible || (status === "revealed" && job.confirmed)) continue;
        if (status === "completed" && !job.finished) continue;
        const result = await ack(job, status);
        if (!primary(job)) return false;
        if (!result.ok) {
          if (!job.warned) onError("未能確認揭曉進度，請核對控制台。");
          job.warned = true;
          applyServerState(result.state);
          return false;
        }
        if (status === "revealed") job.confirmed = true;
        if (status === "completed") active = null;
        applyServerState(result.state);
        job.warned = false;
      }
      return true;
    })().finally(() => { job.sending = null; });
    return job.sending;
  }

  function makeTicket(job) {
    return Object.freeze({
      roundId: job.round.roundId,
      attempt: job.round.attempt,
      visible() {
        if (!primary(job)) return Promise.resolve(false);
        job.visible = true;
        return flush(job);
      },
      completed() {
        if (!primary(job) || !job.visible) return Promise.resolve(false);
        job.finished = true;
        return flush(job);
      }
    });
  }

  function lotteryVisible() {
    return latest?.stageMode !== "award" && !isVideoFullscreenActive(latest);
  }

  async function begin(job) {
    try {
      const result = await request(job.url);
      if (!primary(job) || !canOpen() || !lotteryVisible() || latest.round.status !== "pending") return;
      if (!result.ok || !sameAttempt(job.round, result.round) || result.round.status !== "pending" ||
          !result.prize || !Array.isArray(result.winners) || !result.winners.length) {
        if (!result.ok) onError("未能讀取已保存結果，正在等候控制台同步。");
        return;
      }
      const started = await ack(job, "started");
      if (!primary(job)) return;
      applyServerState(started.state);
      if (!started.ok || started.replayed || !sameAttempt(job.round, started.round) ||
          started.round.status !== "started" || !primary(job) || !canOpen() || !lotteryVisible()) {
        if (!started.ok) onError("未能確認主投影開始揭曉，請核對控制台。");
        return;
      }
      job.opened = true;
      onOpen(result.prize, result.winners, job.ticket);
    } catch {
      if (active === job) cancel();
      onError("揭曉畫面中斷，請由控制台核對後重顯。");
    } finally {
      if (active === job && !job.opened) active = null;
    }
  }

  // Both SSE-triggered polls and ordinary polls enter here. A started round
  // on a fresh page is deliberately left alone until an explicit redisplay.
  function sync(view) {
    observe(view);
    if (active) {
      if (!isPrimary()) cancel();
      else if (active.opened) return flush(active);
      else return active.loading;
    }
    if (!stageId || !onOpen || !isPrimary() || !canOpen() || !lotteryVisible() ||
        latest?.round?.status !== "pending") return Promise.resolve(false);
    const job = { round: latest.round, url: "/api/rounds/" + encodeURIComponent(latest.round.roundId) };
    active = job;
    job.ticket = makeTicket(job);
    job.loading = begin(job);
    return job.loading;
  }

  function submit(url, body, isDraw) {
    if (mutation) return mutation;
    mutation = (async () => {
      const result = await request(url, body);
      if (isDraw && !result.uncertain && pendingRequest?.requestId === body.requestId) remember(null);
      if (result.state && isDraw) {
        applyServerState(result.state);
        if (stageId) void sync();
      }
      if (!result.ok) onError(result.error);
      refresh();
      return result;
    })().finally(() => { mutation = null; });
    return mutation;
  }

  function reject(message) {
    onError(message);
    refresh();
    return Promise.resolve({ ok: false, error: message });
  }

  function draw(view, prizeId) {
    if (mutation) return mutation;
    if (stageId && !isPrimary()) return reject("只可由主投影或控制台開抽。");
    // The incoming snapshot can itself clear the uncertain intent. A click
    // made as a retry must still target the original request, never the next prize.
    const retry = pendingRequest;
    observe(view);
    if (retry) return submit("/api/draw", retry, true);
    const selected = prizeId || view?.selectedPrizeId || view?.nextPrize?.prizeId;
    if (!view || !selected || !view.nextRoundId || !Number.isSafeInteger(view.version) ||
        isOlderStageState(latest, view) || view.drawBlocked || view.healthOk === false ||
        view.health?.ok === false || (view.round && view.round.status !== "completed") || !lotteryVisible()) {
      return reject("請先核對舞台狀態及已保存的輪次。");
    }
    remember({
      requestId: makeRequestId(), expectedVersion: view.version, expectedShowSeq: view.showSeq,
      roundId: view.nextRoundId, prizeId: selected
    });
    return submit("/api/draw", pendingRequest, true);
  }

  function redisplay(view, force = false) {
    if (mutation) return mutation;
    if (!view?.round || isOlderStageState(latest, view)) return reject("請先核對已保存輪次。");
    return submit("/api/admin/rounds/" + encodeURIComponent(view.round.roundId) + "/redisplay", {
      expectedVersion: view.version, attempt: view.round.attempt, force
    }, false);
  }

  return {
    draw, redisplay, sync, cancel,
    get pendingRequest() { return pendingRequest ? { ...pendingRequest } : null; },
    get busy() { return Boolean(mutation); },
    get activeTicket() { return active?.opened ? active.ticket : null; }
  };
}

module.exports = { createRoundClient, cancelStageReveal };
