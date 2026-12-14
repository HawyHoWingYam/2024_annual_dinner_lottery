const { createHash, randomUUID } = require("node:crypto");
const { TIERS, resolvePool, validateDataset, computeQuotaStats } = require("../product/src/lottery/lotteryEngine.cjs");

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function datasetDigest({ participants, prizes, poolQuotas }) {
  // Physical line numbers can change on a CSV round-trip without changing its meaning.
  return digest(JSON.stringify([participants, prizes, poolQuotas], (key, value) =>
    key === "rowNumber" || key === "subItemsRaw" ? undefined : value
  ));
}

function newState() {
  return {
    schemaVersion: 2,
    version: 1,
    selectedPrizeId: null,
    records: [],
    legacyRecords: 0,
    rounds: [],
    retiredRequestHashes: [],
    nextRoundId: randomUUID(),
    datasetDigest: null
  };
}

const text = value => typeof value === "string" && value.trim() !== "";
const positive = value => Number.isSafeInteger(value) && value > 0;
const hash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const timestamp = value => text(value) && Number.isFinite(Date.parse(value));
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);

function check(ok, field) {
  if (!ok) throw new Error("抽獎狀態資料異常，請核對 " + field);
}

function assertRecords(records) {
  check(Array.isArray(records), "records");
  const ids = new Set();
  const people = new Set();
  const tickets = new Set();
  const slots = new Set();
  for (const record of records) {
    check(record && typeof record === "object", "record");
    for (const key of ["recordId", "prizeId", "itemName", "ticketNo", "participantId", "name", "pool"]) {
      check(text(record[key]), key);
    }
    for (const key of ["label", "department", "subItem"]) {
      check(record[key] === undefined || typeof record[key] === "string", key);
    }
    check(TIERS.includes(record.tier) && timestamp(record.drawnAt), "tier / drawnAt");
    check(record.status === "VALID" ? record.voidedAt == null :
      record.status === "VOIDED" && timestamp(record.voidedAt), "status / voidedAt");
    if (record.slotIndex !== undefined) {
      check(Number.isSafeInteger(record.slotIndex) && record.slotIndex >= 0, "slotIndex");
      if (record.status === "VALID") {
        const slot = JSON.stringify([record.prizeId, record.slotIndex]);
        check(!slots.has(slot), "slotIndex");
        slots.add(slot);
      }
    }
    check(!ids.has(record.recordId) && !people.has(record.participantId) && !tickets.has(record.ticketNo),
      "recordId / participantId / ticketNo");
    ids.add(record.recordId);
    people.add(record.participantId);
    tickets.add(record.ticketNo);
  }
}

function drawRequestHash({ prizeId, roundId, expectedVersion, expectedShowSeq = null }) {
  return digest(JSON.stringify([prizeId, roundId, expectedVersion, expectedShowSeq]));
}

function assertState(state) {
  check(state && positive(state.version), "version");
  check(state.selectedPrizeId === null || text(state.selectedPrizeId), "selectedPrizeId");
  assertRecords(state.records);
  check(state.schemaVersion === 2 && identifier(state.nextRoundId), "schemaVersion / nextRoundId");
  check(state.datasetDigest === null || hash(state.datasetDigest), "datasetDigest");
  check(Array.isArray(state.rounds) && Array.isArray(state.retiredRequestHashes) &&
    state.retiredRequestHashes.every(hash), "rounds");
  check(Number.isSafeInteger(state.legacyRecords) && state.legacyRecords >= 0, "legacyRecords");
  let pos = state.legacyRecords;
  let previousVersion = 1;
  const requests = new Set(state.retiredRequestHashes);
  const roundIds = new Set([state.nextRoundId]);
  for (const round of state.rounds) {
    check(round && identifier(round.roundId) && !roundIds.has(round.roundId), "roundId");
    roundIds.add(round.roundId);
    check(identifier(round.requestId) && !requests.has(digest(round.requestId)), "requestId");
    requests.add(digest(round.requestId));
    check(positive(round.version) && round.version > previousVersion && round.version <= state.version, "round.version");
    previousVersion = round.version;
    check(round.expectedShowSeq === null || (Number.isSafeInteger(round.expectedShowSeq) && round.expectedShowSeq >= 0),
      "expectedShowSeq");
    check(round.requestHash === drawRequestHash({ ...round, expectedVersion: round.version - 1 }), "requestHash");
    check(typeof round.isRedraw === "boolean" && positive(round.attempt) &&
      Array.isArray(round.recordIds) && round.recordIds.length > 0, "round");
    check(["pending", "started", "completed", "interrupted"].includes(round.status), "round.status");
    for (const key of ["startedAt", "revealedAt", "completedAt"]) {
      check(round[key] === null || timestamp(round[key]), key);
    }
    check(round.startedAt ? hash(round.presenterHash) : round.presenterHash === null, "presenterHash");
    check(!round.revealedAt || round.startedAt, "revealedAt");
    check(round.status === "completed" ? round.completedAt && round.revealedAt :
      !round.completedAt && round === state.rounds.at(-1), "completedAt");
    if (round.status === "pending") check(!round.startedAt, "pending");
    if (round.status === "started") check(round.startedAt, "started");
    for (const id of round.recordIds) {
      const record = state.records[pos++];
      check(record && record.recordId === id && record.prizeId === round.prizeId, "recordIds");
      if (round.status !== "completed") check(record.status === "VALID", "active round");
    }
  }
  check(pos === state.records.length, "round records");
}

function decode(raw) {
  const parsed = JSON.parse(raw.toString().replace(/^\uFEFF/, ""));
  check(parsed && typeof parsed === "object" && !Array.isArray(parsed), "state");
  if (parsed.schemaVersion === undefined) {
    check(Object.keys(parsed).length === 3 &&
      ["version", "selectedPrizeId", "records"].every(key => Object.hasOwn(parsed, key)), "legacy state");
    const state = { ...newState(), ...parsed, legacyRecords: parsed.records?.length };
    assertState(state);
    return state;
  }
  const { checksum, ...state } = parsed;
  check(checksum === digest(JSON.stringify(state)), "checksum");
  assertState(state);
  return state;
}

function encode(state) {
  assertState(state);
  const checksum = digest(JSON.stringify(state));
  return JSON.stringify({ ...state, checksum }, null, 2) + "\n";
}

function assertMatchesDataset(state, data) {
  check(state.datasetDigest === null || state.datasetDigest === datasetDigest(data), "CSV 版本");
  check(state.selectedPrizeId === null || data.prizes.some(p => p.prizeId === state.selectedPrizeId), "selectedPrizeId");
  if (!state.records.length) return;
  const validation = validateDataset({ ...data, existingRecords: state.records });
  check(data.ok && validation.ok, "CSV / records");
  const byTicket = new Map(data.participants.map(person => [person.ticketNo, person]));
  const prizes = new Map(data.prizes.map(prize => [prize.prizeId, prize]));
  for (const record of state.records) {
    const person = byTicket.get(record.ticketNo);
    const pool = resolvePool(person, data.poolQuotas);
    check(person?.eligible && person.participantId === record.participantId && person.name === record.name &&
      pool?.pool === record.pool && pool.allowedTiers.includes(record.tier) &&
      prizes.get(record.prizeId)?.tier === record.tier, "抽獎紀錄與參加者資格");
  }
  const stats = computeQuotaStats({ ...data, records: state.records });
  check(stats.pools.every(pool => pool.validWinners <= pool.winnerQuota) &&
    stats.ft.validSmallMedium <= stats.ft.smallMediumCap, "已使用名額");
}

module.exports = { newState, digest, identifier, datasetDigest, encode, decode, drawRequestHash, assertMatchesDataset };
