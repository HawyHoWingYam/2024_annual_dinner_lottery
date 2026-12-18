const { randomUUID } = require("node:crypto");
const { computeQuotaStats, drawForPrize, findNextPrizeId } = require("../product/src/lottery/lotteryEngine.cjs");
const { identifier, digest, drawRequestHash, datasetDigest } = require("./lotteryState");
const { sanitizeNonTieredText, sanitizeDepartment, sanitizePrizeItemName, sanitizeWinnerName } = require("./speechPlan");

function publicPrize(prize, isRedraw = prize.isRedraw) {
  return {
    prizeId: prize.prizeId,
    displayLabel: sanitizeNonTieredText(prize.label || ""),
    itemName: sanitizePrizeItemName(prize.itemName),
    isRedraw: Boolean(isRedraw)
  };
}

function publicAward(award) {
  if (!award) return null;
  return {
    ...award,
    title: sanitizeNonTieredText(award.title),
    subtitle: sanitizeNonTieredText(award.subtitle),
    winners: award.winners.map(winner => ({
      name: sanitizeWinnerName(winner.name),
      department: sanitizeDepartment(winner.department),
      note: sanitizeNonTieredText(winner.note)
    }))
  };
}

function summary(round) {
  if (!round) return null;
  const { roundId, version, status, attempt, startedAt, revealedAt, completedAt } = round;
  return { roundId, version, status, attempt, startedAt, revealedAt, completedAt };
}

function resultFor(state, round) {
  const byId = new Map(state.records.map(record => [record.recordId, record]));
  const records = round.recordIds.map(id => byId.get(id));
  return {
    roundId: round.roundId,
    version: round.version,
    round: summary(round),
    prize: publicPrize(records[0], round.isRedraw),
    winners: records.map(record => ({
      recordId: record.recordId,
      name: sanitizeWinnerName(record.name),
      department: sanitizeDepartment(record.department),
      subItem: sanitizeNonTieredText(record.subItem || "")
    }))
  };
}

function blockedByShow(showState) {
  return showState.stageMode !== "lottery" ||
    (showState.video.active && showState.video.mode === "fullscreen");
}

function isStageDrawRequest(req) {
  const body = req?.body;
  const headers = req?.headers ?? {};
  if (body && Object.hasOwn(body, "stageId") && body.stageId !== undefined) return true;
  if (Object.hasOwn(headers, "x-stage-id") && headers["x-stage-id"] !== undefined) return true;
  const normalize = value => typeof value === "string" ? value.trim().toLowerCase() : "";
  const values = value => Array.isArray(value) ? value : [value];
  return values(headers["x-client-role"]).some(value => normalize(value) === "stage") ||
    values(headers["x-stage-client"]).some(value => !["", "0", "false"].includes(normalize(value)));
}

function attachLotteryRounds(router, {
  store, getDataset, readDataset, getShow, buildStageState, buildAdminState, computeCurrentHealth,
  persist, broadcast, isPrimaryStage, onRoundEvent, handoffPending, voidPromptPending, random
}) {
  function fail(res, status, code, error) {
    return res.status(status).json({ ok: false, code, error, state: buildStageState() });
  }

  function rejectHandoff(res) {
    return fail(res, 409, "HANDOFF_PENDING", "正在等候接手或切換模式，請待交接完成或取消後再操作。");
  }

  function announce(event, round) {
    // The result is already durable. Playback/cue failures must not turn a
    // confirmed draw into a failed HTTP response, or trigger a second draw.
    try {
      Promise.resolve(onRoundEvent(event, resultFor(store.state, round)))
        .catch(() => console.error("[lottery] 未能完成主持提示", event));
    } catch {
      console.error("[lottery] 未能啟動主持提示", event);
    }
    broadcast(event === "saved" ? "draw" : "round-" + event);
  }

  function drawResponse(res, round, replayed) {
    return res.json({
      ok: true, ...resultFor(store.state, round), replayed,
      state: buildStageState(), auditPending: store.auditPending
    });
  }

  router.post("/draw", (req, res) => {
    if (isStageDrawRequest(req) && !isPrimaryStage(req)) {
      return fail(res, 409, "STAGE_NOT_PRIMARY", "只接受主投影或控制台開抽。");
    }
    const { requestId, prizeId, roundId, expectedVersion, expectedShowSeq = null } = req.body || {};
    const state = store.state;
    if (!identifier(requestId)) return fail(res, 400, "INVALID_REQUEST", "請提供有效開抽識別碼。");
    if (store.error) return fail(res, 503, "STORAGE_LOCKED", "抽獎資料待核對，請聯絡控制台。");
    try {
      store.verifyDisk();
    } catch {
      return fail(res, 503, "STORAGE_LOCKED", "未能核對抽獎主檔，請聯絡控制台。");
    }
    const requestHash = drawRequestHash({ prizeId, roundId, expectedVersion, expectedShowSeq });
    const saved = state.rounds.find(r => r.requestId === requestId);
    if (saved) {
      if (saved.requestHash !== requestHash) {
        return fail(res, 409, "REQUEST_CONFLICT", "同一開抽識別碼的內容不同，請核對原輪次。");
      }
      return drawResponse(res, saved, true);
    }
    if (state.retiredRequestHashes.includes(digest(requestId))) {
      return fail(res, 409, "REQUEST_RETIRED", "此開抽要求已重設，請核對現時輪次。");
    }
    if (typeof prizeId !== "string" || !prizeId.trim() || !identifier(roundId) ||
        !Number.isSafeInteger(expectedVersion) ||
        (expectedShowSeq !== null && !Number.isSafeInteger(expectedShowSeq))) {
      return fail(res, 400, "INVALID_REQUEST", "請提供完整開抽資料。");
    }
    const show = getShow();
    if (expectedVersion !== state.version || roundId !== state.nextRoundId ||
        (expectedShowSeq !== null && expectedShowSeq !== show.showSeq)) {
      return fail(res, 409, "STALE_REQUEST", "畫面或輪次已更新，請核對後再開抽。");
    }
    if (store.active()) return fail(res, 409, "ROUND_ACTIVE", "請先完成已保存輪次的揭曉。");
    if (blockedByShow(show)) return fail(res, 409, "STAGE_BLOCKED", "請先返回抽獎畫面。");
    if (handoffPending()) return rejectHandoff(res);
    if (voidPromptPending()) {
      return fail(res, 409, "VOID_PROMPT_ACTIVE", "補抽提示未讀完，請等播完再開抽。");
    }
    if (!computeCurrentHealth().ok) return fail(res, 400, "DATA_INVALID", "設定資料待核對，請聯絡控制台。");

    const data = getDataset();
    // A direct CSV edit can precede its watcher notification, or the watcher
    // may reject an invalid edit. Never sample a superseded roster in either case.
    const diskData = readDataset();
    if (!diskData.ok || datasetDigest(diskData) !== datasetDigest(data)) {
      return fail(res, 409, "DATA_CHANGED", "設定檔已有變更，請先由控制台核對。");
    }
    const prize = computeQuotaStats({ ...data, records: state.records }).prizes.find(p => p.prizeId === prizeId);
    if (!prize || prize.remaining <= 0) return fail(res, 400, "PRIZE_UNAVAILABLE", "此獎項目前無法開抽。");

    const draw = drawForPrize({
      ...data, records: state.records, prizeId, random, idFactory: () => randomUUID()
    });
    if (!draw.ok || draw.drawnRecords.length === 0) {
      return fail(res, 400, "NO_CANDIDATE", "暫時無法完成抽獎，請聯絡控制台。");
    }
    const round = {
      roundId, requestId, requestHash, expectedShowSeq, version: state.version + 1,
      prizeId, isRedraw: prize.isRedraw, recordIds: draw.drawnRecords.map(r => r.recordId),
      status: "pending", attempt: 1, startedAt: null, revealedAt: null, completedAt: null, presenterHash: null
    };
    if (!persist(res, {
      records: draw.records,
      selectedPrizeId: findNextPrizeId(data.prizes, draw.records, null),
      rounds: [...state.rounds, round]
    }, { audit: true })) return;
    announce("saved", round);
    return drawResponse(res, round, false);
  });

  router.get(["/rounds", "/rounds/:roundId"], (req, res) => {
    const round = req.params.roundId ? store.state.rounds.find(r => r.roundId === req.params.roundId) : store.latest();
    if (!round) return res.status(404).json({ ok: false, error: "找不到指定輪次。" });
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, ...resultFor(store.state, round) });
  });

  function persistRound(res, round) {
    return persist(res, { rounds: [...store.state.rounds.slice(0, -1), round] }, { presentation: true });
  }

  router.post("/rounds/:roundId/ack", (req, res) => {
    const { status, attempt, stageId } = req.body || {};
    if (!isPrimaryStage(req) || !stageId || typeof stageId !== "string") {
      return fail(res, 403, "NOT_PRIMARY", "只有主投影可以回報揭曉進度。");
    }
    const current = store.latest();
    if (!current || current.roundId !== req.params.roundId || current.attempt !== attempt ||
        current.status === "interrupted") {
      return fail(res, 409, "STALE_ACK", "揭曉進度已變更，請核對輪次。");
    }
    if (!["started", "revealed", "completed"].includes(status)) {
      return fail(res, 400, "INVALID_ACK", "無效的揭曉進度。");
    }
    const presenterHash = digest(stageId);
    if (current.presenterHash && current.presenterHash !== presenterHash) {
      return fail(res, 409, "PRESENTER_CHANGED", "主投影已變更，請由控制台確認重顯。");
    }
    const field = status + "At";
    if (current[field]) return res.json({ ok: true, replayed: true, round: summary(current), state: buildStageState() });
    if ((status === "started" && (current.status !== "pending" || blockedByShow(getShow()))) ||
        (status === "revealed" && current.status !== "started") ||
        (status === "completed" && !current.revealedAt)) {
      return fail(res, 409, "OUT_OF_ORDER", "揭曉進度不符，請先核對畫面。");
    }
    const round = {
      ...current, status: status === "revealed" ? "started" : status,
      [field]: new Date().toISOString(), presenterHash
    };
    if (!persistRound(res, round)) return;
    announce(status, round);
    return res.json({ ok: true, replayed: false, round: summary(round), state: buildStageState() });
  });

  router.post("/admin/rounds/:roundId/redisplay", (req, res) => {
    const { expectedVersion, attempt, force } = req.body || {};
    const current = store.latest();
    if (!current || current.roundId !== req.params.roundId || current.attempt !== attempt ||
        expectedVersion !== store.state.version || blockedByShow(getShow()) ||
        (["pending", "started"].includes(current.status) && force !== true)) {
      return fail(res, 409, "STALE_REDISPLAY", "請核對目前輪次、進度及舞台狀態後再重顯。");
    }
    if (handoffPending()) return rejectHandoff(res);
    if (voidPromptPending()) return fail(res, 409, "VOID_PROMPT_ACTIVE", "補抽提示未讀完，請等播完再重顯。");
    if (store.state.records.some(r => r.status === "VOIDED" && current.recordIds.includes(r.recordId))) {
      return fail(res, 409, "VOIDED_RESULT", "該輪已有作廢紀錄，不能重顯。");
    }
    const round = {
      ...current, status: "pending", attempt: current.attempt + 1,
      startedAt: null, revealedAt: null, completedAt: null, presenterHash: null
    };
    if (!persistRound(res, round)) return;
    broadcast("round-redisplay");
    return res.json({ ok: true, round: summary(round), state: buildAdminState() });
  });

  router.post("/admin/audit/repair", (req, res) => {
    const ok = store.repairAudit();
    broadcast("audit");
    return res.status(ok ? 200 : 503).json({
      ok, state: buildAdminState(), ...(!ok && { error: "未能重建稽核檔，請核對主檔並確認檔案未被佔用。" })
    });
  });
}

module.exports = { isStageDrawRequest, publicPrize, publicAward, summary, blockedByShow, attachLotteryRounds };
