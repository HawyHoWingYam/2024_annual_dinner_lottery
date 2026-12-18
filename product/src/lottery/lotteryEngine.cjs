const TIERS = ["Small", "Medium", "Large", "Grand"];
const MAX_PRIZE_COUNT = 10000;
const TIER_SET = new Set(TIERS);
const LARGE_GRAND_TIERS = new Set(["Large", "Grand"]);
const SMALL_MEDIUM_TIERS = new Set(["Small", "Medium"]);

function normalizeKeyPart(value) {
  return String(value ?? "").trim().toUpperCase();
}

function makePoolKey(group, role) {
  return `${normalizeKeyPart(group)}::${normalizeKeyPart(role)}`;
}

function isFtPool(poolConfig) {
  return Boolean(poolConfig && normalizeKeyPart(poolConfig.role) === "FT");
}

function isLargeGrandEligibleFtPool(poolConfig) {
  return isFtPool(poolConfig) && Array.isArray(poolConfig.allowedTiers) &&
    poolConfig.allowedTiers.some(tier => LARGE_GRAND_TIERS.has(tier));
}

const LARGE_BIT = 4;
const GRAND_BIT = 8;
const ALL_TIERS = (1 << TIERS.length) - 1;

function getEffectivePoolTierMask(pool) {
  if (!Array.isArray(pool.allowedTiers)) return 0;
  const mask = TIERS.reduce((bits, tier, i) =>
    pool.allowedTiers.includes(tier) ? bits | (1 << i) : bits, 0);
  return isFtPool(pool) ? mask : mask & ~(LARGE_BIT | GRAND_BIT);
}

function tierDemand(prizes, field) {
  const demand = TIERS.map(() => 0);
  for (const prize of prizes) {
    const i = TIERS.indexOf(prize.tier);
    if (i >= 0 && Number.isInteger(prize[field])) demand[i] += prize[field];
  }
  return demand;
}

function hallCoverage(pools, demandByTier, getCapacity) {
  const demand = Array(ALL_TIERS + 1).fill(0);
  const supply = Array(ALL_TIERS + 1).fill(0);
  for (let mask = 1; mask <= ALL_TIERS; mask++) {
    for (let i = 0; i < TIERS.length; i++) {
      if (mask & (1 << i)) demand[mask] += demandByTier[i];
    }
  }
  // A pool contributes once even if it serves several tiers in the subset.
  for (const pool of pools) {
    const bits = getEffectivePoolTierMask(pool);
    const capacity = getCapacity(pool);
    for (let mask = 1; mask <= ALL_TIERS; mask++) {
      if (mask & bits) supply[mask] += capacity;
    }
  }
  return { demand, supply };
}

function computeLargeGrandFtSmallMediumBudget(ftLargeGrandPools, largeSlots, grandSlots, getCapacity) {
  let L = 0, G = 0, B = 0;
  let smCapL = 0, smCapG = 0, smCapB = 0;
  for (const pool of ftLargeGrandPools) {
    const bits = getEffectivePoolTierMask(pool);
    const capacity = getCapacity(pool);
    const flexible = pool.allowedTiers.some(t => SMALL_MEDIUM_TIERS.has(t)) ? capacity : 0;
    if ((bits & LARGE_BIT) && (bits & GRAND_BIT)) {
      B += capacity;
      smCapB += flexible;
    } else if (bits & LARGE_BIT) {
      L += capacity;
      smCapL += flexible;
    } else {
      G += capacity;
      smCapG += flexible;
    }
  }
  const slackL = L + B - largeSlots;
  const slackG = G + B - grandSlots;
  const slackLG = L + G + B - largeSlots - grandSlots;
  if (slackLG <= 0) return 0;

  // Spending shared capacity consumes both singleton slacks. The optimum
  // lies between the two breakpoints, clipped to the feasible interval.
  const maxB = Math.min(smCapB, Math.max(0, Math.min(slackL, slackG, slackLG)));
  const mid = Math.floor((slackL + slackG - smCapL - smCapG) / 2);
  const clamp = x => Math.max(0, Math.min(maxB, x));
  const budget = x => Math.min(slackLG, x +
    Math.min(smCapL, Math.max(0, slackL - x)) +
    Math.min(smCapG, Math.max(0, slackG - x)));
  return Math.max(budget(0), budget(maxB), budget(clamp(mid)), budget(clamp(mid + 1)));
}

function buildPoolLookup(poolQuotas = []) {
  const byGroupRole = new Map();
  const byName = new Map();
  for (const poolConfig of poolQuotas) {
    if (!poolConfig) continue;
    const key = makePoolKey(poolConfig.group, poolConfig.role);
    if (!byGroupRole.has(key)) {
      byGroupRole.set(key, poolConfig);
    }
    if (poolConfig.pool && !byName.has(poolConfig.pool)) {
      byName.set(poolConfig.pool, poolConfig);
    }
  }
  return { byGroupRole, byName };
}

function resolvePool(participant, poolQuotas = []) {
  if (!participant || !Array.isArray(poolQuotas)) return null;
  const targetGroup = normalizeKeyPart(participant.group);
  const targetRole = normalizeKeyPart(participant.role);
  return (
    poolQuotas.find(
      poolConfig =>
        poolConfig &&
        normalizeKeyPart(poolConfig.group) === targetGroup &&
        normalizeKeyPart(poolConfig.role) === targetRole
    ) || null
  );
}

function expandPrizeSubItems(prize) {
  const count = Number.isInteger(prize?.count) && prize.count > 0 ? prize.count : 0;
  if (count === 0) return [];
  if (count > MAX_PRIZE_COUNT) throw new RangeError(`count 不可超過 ${MAX_PRIZE_COUNT}`);

  const subItems = Array.isArray(prize?.subItems) ? prize.subItems : [];
  if (subItems.length === 0) {
    return Array.from({ length: count }, () => "");
  }

  const expanded = [];
  for (const item of subItems) {
    const name = String(item?.name ?? "").trim();
    const qty = Number.isInteger(item?.quantity) && item.quantity > 0 ? item.quantity : 0;
    const take = Math.min(qty, count - expanded.length);
    for (let i = 0; i < take; i += 1) {
      expanded.push(name);
    }
    if (expanded.length === count) break;
  }

  while (expanded.length < count) expanded.push("");
  return expanded;
}

function validateDataset({ participants = [], prizes = [], poolQuotas = [], existingRecords = [] } = {}) {
  const checks = [];
  const errors = [];
  const warnings = [];

  function pushCheck(check) {
    checks.push(check);
    if (check.status === "ERROR") {
      errors.push(check.detail || check.label);
    } else if (check.status === "WARN") {
      warnings.push(check.detail || check.label);
    }
  }

  const missingSets = [];
  if (!Array.isArray(participants) || participants.length === 0) missingSets.push("participants.csv");
  if (!Array.isArray(prizes) || prizes.length === 0) missingSets.push("prizes.csv");
  if (!Array.isArray(poolQuotas) || poolQuotas.length === 0) missingSets.push("pool_quotas.csv");

  pushCheck({
    key: "datasets_non_empty",
    label: "資料表完整性",
    actual: `參加者 ${participants.length} / 獎項 ${prizes.length} / 組別 ${poolQuotas.length}`,
    expected: "三份設定檔皆至少包含 1 筆資料",
    status: missingSets.length === 0 ? "OK" : "ERROR",
    detail:
      missingSets.length === 0
        ? "三份設定檔皆已載入資料"
        : `以下設定檔不可為空：${missingSets.join(", ")}`
  });

  // 1. Unique ticket_no
  const ticketSeen = new Map();
  const duplicateTickets = [];
  let blankTickets = 0;
  for (const [index, participant] of participants.entries()) {
    const ticketNo = String(participant?.ticketNo ?? "").trim();
    const row = participant?.rowNumber || index + 2;
    if (!ticketNo) {
      blankTickets += 1;
      continue;
    }
    if (ticketSeen.has(ticketNo)) {
      duplicateTickets.push(`第 ${row} 列與第 ${ticketSeen.get(ticketNo)} 列重複`);
    } else {
      ticketSeen.set(ticketNo, row);
    }
  }

  pushCheck({
    key: "unique_ticket_no",
    label: "抽獎券號（ticket_no）唯一性",
    actual: `${ticketSeen.size} 張不重複 / ${participants.length} 筆`,
    expected: "全部唯一且不可為空",
    status: duplicateTickets.length === 0 && blankTickets === 0 ? "OK" : "ERROR",
    detail:
      duplicateTickets.length === 0 && blankTickets === 0
        ? "所有參加者票號皆唯一"
        : [
            blankTickets > 0 ? `有 ${blankTickets} 筆空白 ticket_no` : "",
            duplicateTickets.length > 0
              ? `發現重複 ticket_no（${duplicateTickets.length} 筆）：${[...new Set(duplicateTickets)].slice(0, 5).join(", ")}`
              : ""
          ]
            .filter(Boolean)
            .join("；")
  });

  const identities = new Map();
  const identityErrors = [];
  participants.forEach((participant, index) => {
    const id = String(participant?.participantId ?? "").trim();
    const line = participant?.rowNumber || index + 2;
    if (!id) identityErrors.push(`第 ${line} 列：participant_id 不可為空`);
    else if (identities.has(id)) identityErrors.push(`第 ${line} 列：participant_id 與第 ${identities.get(id)} 列重複`);
    else identities.set(id, line);
    if (typeof participant?.eligible !== "boolean") identityErrors.push(`第 ${line} 列：eligible 無效`);
  });
  pushCheck({
    key: "unique_participant_id",
    label: "參加者身分及資格",
    actual: identities.size,
    expected: participants.length,
    status: identityErrors.length ? "ERROR" : "OK",
    detail: identityErrors.slice(0, 5).join("；") || "每個 participant_id 只有一張票"
  });

  // 2. Unique prize_id & valid tiers
  const prizeSeen = new Set();
  const duplicatePrizeIds = [];
  const invalidPrizeIssues = [];
  for (const prize of prizes) {
    const prizeId = String(prize?.prizeId ?? "").trim();
    if (!prizeId) {
      invalidPrizeIssues.push("存在空白 prize_id");
    } else if (prizeSeen.has(prizeId)) {
      duplicatePrizeIds.push(prizeId);
    } else {
      prizeSeen.add(prizeId);
    }
    if (!TIER_SET.has(prize?.tier)) {
      invalidPrizeIssues.push(`獎項 ${prizeId || "(未命名)"} 資格層級「${prize?.tier}」無效`);
    }
    if (!Number.isInteger(prize?.count) || prize.count <= 0) {
      invalidPrizeIssues.push(`獎項 ${prizeId || "(未命名)"} count 必須為正整數`);
    } else if (prize.count > MAX_PRIZE_COUNT) {
      invalidPrizeIssues.push(`獎項 ${prizeId} count 不可超過 ${MAX_PRIZE_COUNT}`);
    }
    if (!Number.isInteger(prize?.drawCount) || prize.drawCount <= 0) {
      invalidPrizeIssues.push(`獎項 ${prizeId || "(未命名)"} draw_count 必須為正整數`);
    } else if (prize.drawCount > MAX_PRIZE_COUNT) {
      invalidPrizeIssues.push(`獎項 ${prizeId} draw_count 不可超過 ${MAX_PRIZE_COUNT}`);
    }
  }

  pushCheck({
    key: "valid_prizes",
    label: "獎項編號與設定合法性",
    actual: `${prizeSeen.size} 個獎項`,
    expected: "prize_id 唯一、tier 合法且名額為正整數",
    status: duplicatePrizeIds.length === 0 && invalidPrizeIssues.length === 0 ? "OK" : "ERROR",
    detail:
      duplicatePrizeIds.length === 0 && invalidPrizeIssues.length === 0
        ? "所有獎項設定皆合法"
        : [
            duplicatePrizeIds.length > 0
              ? `重複 prize_id：${[...new Set(duplicatePrizeIds)].join(", ")}`
              : "",
            ...invalidPrizeIssues.slice(0, 5)
          ]
            .filter(Boolean)
            .join("；")
  });

  // 2b. Prize sub_items quantity sum === prize.count (when non-empty)
  const subItemIssues = [];
  let prizesWithSubItems = 0;
  for (const prize of prizes) {
    const subItems = Array.isArray(prize?.subItems) ? prize.subItems : [];
    if (subItems.length === 0) continue;
    prizesWithSubItems += 1;
    const prizeId = String(prize?.prizeId ?? "").trim() || "(未命名)";
    let hasInvalidEntry = false;
    let qtySum = 0;
    for (const item of subItems) {
      const name = String(item?.name ?? "").trim();
      const qty = item?.quantity;
      if (!name || !Number.isInteger(qty) || qty <= 0) {
        hasInvalidEntry = true;
        subItemIssues.push(`獎項 ${prizeId} 包含無效的 sub_items 項目`);
        break;
      }
      if (qty > MAX_PRIZE_COUNT - qtySum) {
        hasInvalidEntry = true;
        subItemIssues.push(`獎項 ${prizeId} sub_items 總數量不可超過 ${MAX_PRIZE_COUNT}`);
        break;
      }
      qtySum += qty;
    }
    if (!hasInvalidEntry && Number.isInteger(prize?.count) && prize.count > 0 && qtySum !== prize.count) {
      subItemIssues.push(
        `獎項 ${prizeId}（${prize.itemName || ""}）的 sub_items 總數量 (${qtySum}) 與獎項名額 count (${prize.count}) 不符`
      );
    }
  }

  pushCheck({
    key: "prize_sub_items",
    label: "獎項具體獎品明細（sub_items）數量一致性",
    actual:
      subItemIssues.length === 0
        ? `${prizesWithSubItems} 個含明細獎項皆相符`
        : `${subItemIssues.length} 項不符`,
    expected: "有填寫 sub_items 時，各子項數量加總須等於該獎項 count",
    status: subItemIssues.length === 0 ? "OK" : "ERROR",
    detail:
      subItemIssues.length === 0
        ? prizesWithSubItems > 0
          ? `所有 ${prizesWithSubItems} 個含具體獎品明細的獎項數量加總皆與 count 一致`
          : "目前獎項皆未設定具體獎品明細"
        : subItemIssues.slice(0, 5).join("；")
  });

  // 3. Unique pool definitions
  const poolNameSeen = new Set();
  const poolKeySeen = new Set();
  const duplicatePools = [];
  const invalidPoolIssues = [];
  for (const poolConfig of poolQuotas) {
    const poolName = String(poolConfig?.pool ?? "").trim();
    const key = makePoolKey(poolConfig?.group, poolConfig?.role);
    if (!poolName) {
      invalidPoolIssues.push("存在空白 pool 名稱");
    } else if (poolNameSeen.has(poolName)) {
      duplicatePools.push(poolName);
    } else {
      poolNameSeen.add(poolName);
    }
    if (poolKeySeen.has(key)) {
      duplicatePools.push(`${poolConfig?.group}/${poolConfig?.role}`);
    } else {
      poolKeySeen.add(key);
    }
    if (!Number.isInteger(poolConfig?.winnerQuota) || poolConfig.winnerQuota < 0) {
      invalidPoolIssues.push(`組別 ${poolName} 的 winner_quota 必須為非負整數`);
    }
    if (!Array.isArray(poolConfig?.allowedTiers) || poolConfig.allowedTiers.length === 0) {
      invalidPoolIssues.push(`組別 ${poolName} 的 allowed_tiers 不可為空`);
    } else {
      const badTiers = poolConfig.allowedTiers.filter(t => !TIER_SET.has(t));
      if (badTiers.length > 0) {
        invalidPoolIssues.push(`組別 ${poolName} 包含無效 tier：${badTiers.join(", ")}`);
      }
      if (!isFtPool(poolConfig) && poolConfig.allowedTiers.some(tier => LARGE_GRAND_TIERS.has(tier))) {
        invalidPoolIssues.push(`第 ${poolConfig.rowNumber || poolQuotas.indexOf(poolConfig) + 2} 列：非 FT 組別的 allowed_tiers 不可包含 Large 或 Grand`);
      }
    }
  }

  pushCheck({
    key: "unique_pool_definitions",
    label: "組別配額定義唯一性",
    actual: `${poolQuotas.length} 個組別`,
    expected: "pool 名稱與 (group, role) 組合皆唯一",
    status: duplicatePools.length === 0 && invalidPoolIssues.length === 0 ? "OK" : "ERROR",
    detail:
      duplicatePools.length === 0 && invalidPoolIssues.length === 0
        ? "所有參加者組別定義皆唯一且合法"
        : [
            duplicatePools.length > 0 ? `重複組別定義：${[...new Set(duplicatePools)].join(", ")}` : "",
            ...invalidPoolIssues.slice(0, 5)
          ]
            .filter(Boolean)
            .join("；")
  });

  // 4. Participant pool mapping & per-pool counts
  const { byGroupRole } = buildPoolLookup(poolQuotas);
  const poolCounts = new Map();
  for (const poolConfig of poolQuotas) {
    poolCounts.set(poolConfig.pool, { total: 0, eligible: 0 });
  }

  const unmappedParticipants = [];
  let eligibleParticipants = 0;

  for (const participant of participants) {
    if (participant.eligible) eligibleParticipants += 1;
    const key = makePoolKey(participant.group, participant.role);
    const matched = byGroupRole.get(key);
    if (!matched) {
      unmappedParticipants.push(`第 ${participant.rowNumber || participants.indexOf(participant) + 2} 列 group/role (${participant.group}/${participant.role})`);
      continue;
    }
    const counter = poolCounts.get(matched.pool);
    counter.total += 1;
    if (participant.eligible) {
      counter.eligible += 1;
    }
  }

  pushCheck({
    key: "all_participants_mapped",
    label: "參加者組別對應檢查",
    actual: `${participants.length - unmappedParticipants.length} / ${participants.length} 已對應`,
    expected: "100% 對應至已定義組別",
    status: unmappedParticipants.length === 0 ? "OK" : "ERROR",
    detail:
      unmappedParticipants.length === 0
        ? "所有參加者皆成功對應至參加者組別"
        : `有 ${unmappedParticipants.length} 位參加者無法對應至任何組別：${unmappedParticipants.slice(0, 5).join(", ")}`
  });

  // 5. Per-pool eligible >= winner_quota
  const poolBreakdown = [];
  for (const poolConfig of poolQuotas) {
    const counts = poolCounts.get(poolConfig.pool) || { total: 0, eligible: 0 };
    const enough = counts.eligible >= poolConfig.winnerQuota;
    poolBreakdown.push({
      pool: poolConfig.pool,
      group: poolConfig.group,
      role: poolConfig.role,
      isFt: isFtPool(poolConfig),
      totalParticipants: counts.total,
      eligibleParticipants: counts.eligible,
      winnerQuota: poolConfig.winnerQuota,
      allowedTiers: [...(poolConfig.allowedTiers || [])]
    });

    pushCheck({
      key: `pool_capacity:${poolConfig.pool}`,
      label: `組別人數 ≥ 配額：${poolConfig.pool}`,
      actual: counts.eligible,
      expected: `≥ ${poolConfig.winnerQuota}`,
      status: enough ? "OK" : "ERROR",
      detail: enough
        ? `${poolConfig.pool} 合格人數 ${counts.eligible} 人（總人數 ${counts.total}），足以支應配額 ${poolConfig.winnerQuota}`
        : `${poolConfig.pool} 合格人數僅 ${counts.eligible} 人，低於組別配額 ${poolConfig.winnerQuota}`
    });
  }

  // 6. Aggregate mathematical consistency checks
  const totalWinnerQuota = poolQuotas.reduce((sum, p) => sum + (Number.isInteger(p.winnerQuota) ? p.winnerQuota : 0), 0);
  const totalFtQuota = poolQuotas
    .filter(p => isFtPool(p))
    .reduce((sum, p) => sum + (Number.isInteger(p.winnerQuota) ? p.winnerQuota : 0), 0);
  const ftLargeGrandPools = poolQuotas.filter(isLargeGrandEligibleFtPool);
  const totalLargeGrandEligibleFtQuota = ftLargeGrandPools
    .reduce((sum, p) => sum + (Number.isInteger(p.winnerQuota) ? p.winnerQuota : 0), 0);
  const totalSmallMediumOnlyFtQuota = totalFtQuota - totalLargeGrandEligibleFtQuota;
  const totalNonFtQuota = totalWinnerQuota - totalFtQuota;

  const totalPrizeSlots = prizes.reduce((sum, p) => sum + (Number.isInteger(p.count) ? p.count : 0), 0);
  const demandByTier = tierDemand(prizes, "count");
  const [, , totalLargeSlots, totalGrandSlots] = demandByTier;
  const totalLargeGrandSlots = totalLargeSlots + totalGrandSlots;
  const totalSmallMediumSlots = prizes
    .filter(p => SMALL_MEDIUM_TIERS.has(p.tier))
    .reduce((sum, p) => sum + (Number.isInteger(p.count) ? p.count : 0), 0);

  pushCheck({
    key: "total_quota_vs_prizes",
    label: "全體組別總配額 ≥ 總獎項名額",
    actual: totalWinnerQuota,
    expected: `≥ ${totalPrizeSlots}`,
    status: totalWinnerQuota >= totalPrizeSlots ? "OK" : "ERROR",
    detail:
      totalWinnerQuota >= totalPrizeSlots
        ? `全體組別總配額 ${totalWinnerQuota}，總獎項名額 ${totalPrizeSlots}`
        : `全體組別總配額（${totalWinnerQuota}）少於總獎項名額（${totalPrizeSlots}），缺少 ${totalPrizeSlots - totalWinnerQuota} 個名額`
  });

  const quota = p => Number.isInteger(p.winnerQuota) ? p.winnerQuota : 0;
  const ftSmallMediumCap = computeLargeGrandFtSmallMediumBudget(
    ftLargeGrandPools, totalLargeSlots, totalGrandSlots, quota
  ) + totalSmallMediumOnlyFtQuota;
  const quotaLabel = totalSmallMediumOnlyFtQuota > 0 ? "可抽 Large 或 Grand 的正職總配額" : "正職總配額";
  pushCheck({
    key: "ft_quota_vs_large_grand",
    label: totalSmallMediumOnlyFtQuota > 0 ? `${quotaLabel} ≥ Large + Grand 名額` : "全體正職（FT）配額 ≥ Large + Grand 名額",
    actual: totalLargeGrandEligibleFtQuota,
    expected: `≥ ${totalLargeGrandSlots}`,
    status: totalLargeGrandEligibleFtQuota >= totalLargeGrandSlots ? "OK" : "ERROR",
    detail:
      totalLargeGrandEligibleFtQuota >= totalLargeGrandSlots
        ? `${quotaLabel} ${totalLargeGrandEligibleFtQuota}，足以涵蓋 Large + Grand 共 ${totalLargeGrandSlots} 名（FT Small/Medium 上限 ${ftSmallMediumCap}）`
        : `${quotaLabel}（${totalLargeGrandEligibleFtQuota}）不足以涵蓋 Large + Grand 總名額（${totalLargeGrandSlots}）`
  });

  const smallMediumCapacity = totalNonFtQuota + ftSmallMediumCap;

  pushCheck({
    key: "small_medium_capacity",
    label: "Small + Medium 可用總配額一致性",
    actual: smallMediumCapacity,
    expected: `≥ ${totalSmallMediumSlots}`,
    status: smallMediumCapacity >= totalSmallMediumSlots ? "OK" : "ERROR",
    detail:
      smallMediumCapacity >= totalSmallMediumSlots
        ? `非 FT 配額 (${totalNonFtQuota}) + FT 可用於 Small/Medium 配額 (${ftSmallMediumCap}) = ${smallMediumCapacity} ≥ Small + Medium 名額 (${totalSmallMediumSlots})`
        : `Small + Medium 可用配額（${smallMediumCapacity}）少於 Small + Medium 獎項總名額（${totalSmallMediumSlots}）`
  });

  // 7. Per-tier allowed pool coverage
  const tierShortages = [];
  const { demand, supply } = hallCoverage(poolQuotas, demandByTier, quota);
  for (const [i, tier] of TIERS.entries()) {
    const tierSlots = demandByTier[i];
    if (tierSlots <= 0) continue;
    const tierQuota = supply[1 << i];
    if (tierQuota < tierSlots) {
      tierShortages.push(`${tier} 可參與配額 (${tierQuota}) < 名額 (${tierSlots})`);
    }
  }

  for (let mask = 1; mask < ALL_TIERS; mask++) {
    if ((mask & (mask - 1)) === 0 || supply[mask] >= demand[mask]) continue;
    const names = TIERS.filter((tier, i) => mask & (1 << i));
    if (names.every(tier => demandByTier[TIERS.indexOf(tier)] > 0)) {
      tierShortages.push(`${names.join(" + ")} 聯合可參與配額 (${supply[mask]}) < 總名額 (${demand[mask]})`);
    }
  }

  if (tierShortages.length > 0) {
    pushCheck({
      key: "tier_pool_coverage",
      label: "各資格層級可參與組別配額覆蓋",
      actual: `${tierShortages.length} 個層級不足`,
      expected: "每個有獎項的層級皆有足夠配額承接",
      status: "ERROR",
      detail: tierShortages.join("；")
    });
  }

  // 8. Existing records compatibility (for safe mid-event prizes.csv updates)
  if (Array.isArray(existingRecords) && existingRecords.length > 0) {
    const prizeById = new Map(prizes.map(p => [p.prizeId, p]));
    const recordStatsByPrize = new Map();

    for (const rec of existingRecords) {
      if (!recordStatsByPrize.has(rec.prizeId)) {
        recordStatsByPrize.set(rec.prizeId, {
          prizeId: rec.prizeId,
          validCount: 0,
          voidedCount: 0,
          tiers: new Set(),
          records: []
        });
      }
      const entry = recordStatsByPrize.get(rec.prizeId);
      if (rec.status === "VALID") entry.validCount += 1;
      else if (rec.status === "VOIDED") entry.voidedCount += 1;
      if (rec.tier) entry.tiers.add(rec.tier);
      if (rec.status === "VALID" || rec.status === "VOIDED") {
        entry.records.push(rec);
      }
    }

    const recordConflicts = [];
    for (const entry of recordStatsByPrize.values()) {
      const targetPrize = prizeById.get(entry.prizeId);
      if (!targetPrize) {
        recordConflicts.push(`已開獎獎項 ${entry.prizeId} 不可刪除`);
        continue;
      }
      if (entry.tiers.size > 0 && !entry.tiers.has(targetPrize.tier)) {
        recordConflicts.push(
          `已開獎獎項 ${entry.prizeId} 不可變更 tier（原 ${[...entry.tiers].join("/")}，新 ${targetPrize.tier}）`
        );
      }
      if (targetPrize.count < entry.validCount) {
        recordConflicts.push(
          `已開獎獎項 ${entry.prizeId} 總名額 (${targetPrize.count}) 不可小於既有有效得獎數 (${entry.validCount})`
        );
      }

      if (!Number.isInteger(targetPrize.count) || targetPrize.count <= 0 || targetPrize.count > MAX_PRIZE_COUNT) {
        recordConflicts.push(`已開獎獎項 ${entry.prizeId} count 必須為 1 至 ${MAX_PRIZE_COUNT} 的整數`);
        continue;
      }
      const newSlots = expandPrizeSubItems(targetPrize);
      let subItemConflict = null;
      const legacyRecords = [];

      for (const rec of entry.records) {
        const expectedSubItem = String(rec.subItem ?? "");
        if (Number.isInteger(rec.slotIndex) && rec.slotIndex >= 0) {
          if (rec.slotIndex >= newSlots.length) {
            subItemConflict = `已開獎獎項 ${entry.prizeId} 既有格位 #${rec.slotIndex + 1} 超出新名額 (${newSlots.length})`;
            break;
          }
          if (newSlots[rec.slotIndex] !== expectedSubItem) {
            subItemConflict = `已開獎獎項 ${entry.prizeId} 不可變更已開獎格位 #${rec.slotIndex + 1} 的具體獎品（原「${expectedSubItem || "無"}」，新「${newSlots[rec.slotIndex] || "無"}」）`;
            break;
          }
        } else {
          legacyRecords.push(rec);
        }
      }

      if (!subItemConflict && legacyRecords.length > 0) {
        const availableCounts = new Map();
        for (const val of newSlots) {
          availableCounts.set(val, (availableCounts.get(val) || 0) + 1);
        }
        for (const rec of legacyRecords) {
          const expectedSubItem = String(rec.subItem ?? "");
          const avail = availableCounts.get(expectedSubItem) || 0;
          if (avail <= 0) {
            subItemConflict = `已開獎獎項 ${entry.prizeId} 不可變更具體獎品明細（與既有紀錄「${expectedSubItem || "無"}」不相容）`;
            break;
          }
          if (rec.status === "VALID") {
            availableCounts.set(expectedSubItem, avail - 1);
          }
        }
      }

      if (subItemConflict) {
        recordConflicts.push(subItemConflict);
      }
    }

    pushCheck({
      key: "existing_records_compatibility",
      label: "既有中獎紀錄相容性（已開獎保護）",
      actual: recordConflicts.length === 0 ? "相容" : `${recordConflicts.length} 項衝突`,
      expected: "已開獎獎項不得刪除、不得更改 tier、不得縮小至小於有效得獎數、不得變更既有具體獎品明細",
      status: recordConflicts.length === 0 ? "OK" : "ERROR",
      detail:
        recordConflicts.length === 0
          ? `既有 ${existingRecords.length} 筆開獎紀錄與新版獎項設定完全相容`
          : recordConflicts.join("；")
    });
  }

  return {
    ok: errors.length === 0,
    checks,
    errors,
    warnings,
    summary: {
      totalParticipants: participants.length,
      eligibleParticipants,
      ineligibleParticipants: participants.length - eligibleParticipants,
      totalPrizes: prizes.length,
      totalPrizeSlots,
      totalSmallMediumSlots,
      totalLargeGrandSlots,
      totalWinnerQuota,
      totalFtQuota,
      totalNonFtQuota,
      ftSmallMediumCap,
      smallMediumCapacity,
      poolBreakdown
    }
  };
}

function hasSlot(record, count) {
  return Number.isInteger(record.slotIndex) && record.slotIndex >= 0 && record.slotIndex < count;
}

function getOccupiedSlots(prize, records) {
  const occupiedSlots = new Set();
  const legacy = [];
  for (const rec of records) {
    if (rec?.prizeId !== prize.prizeId || rec?.status !== "VALID") continue;
    if (hasSlot(rec, prize.count)) occupiedSlots.add(rec.slotIndex);
    else legacy.push(rec);
  }

  // Each index visited accounts for an explicit or inferred winner.
  const inferred = new Map();
  let index = 0;
  for (const rec of legacy) {
    while (occupiedSlots.has(index)) index++;
    if (index >= prize.count) break;
    inferred.set(rec, index);
    occupiedSlots.add(index++);
  }
  return { occupiedSlots, inferred };
}

// Date.parse returns signed integer milliseconds. Seven stable byte passes
// keep even unordered legacy imports linear. Flip the high byte's sign bit.
function chronological(times) {
  if (times.length < 2) return times;
  let buffer = new Array(times.length);
  const offsets = new Uint32Array(256);
  for (let shift = 0; shift <= 48; shift += 8) {
    const divisor = 2 ** shift;
    const sign = shift === 48 ? 128 : 0;
    const digit = time => (Math.floor(time / divisor) & 255) ^ sign;
    offsets.fill(0);
    for (const time of times) offsets[digit(time)]++;
    let start = 0;
    for (let i = 0; i < offsets.length; i++) {
      const size = offsets[i];
      offsets[i] = start;
      start += size;
    }
    for (const time of times) buffer[offsets[digit(time)]++] = time;
    [times, buffer] = [buffer, times];
  }
  return times;
}

function hasUnfilledVoid(prize, records) {
  const voidedSlots = new Set();
  const voidTimes = [];
  for (const rec of records) {
    if (rec?.status !== "VOIDED" || rec.prizeId !== prize.prizeId) continue;
    if (hasSlot(rec, prize.count)) {
      voidedSlots.add(rec.slotIndex);
    } else {
      const time = Date.parse(rec.voidedAt);
      if (!Number.isFinite(time)) return true;
      voidTimes.push(time);
    }
  }
  const { occupiedSlots, inferred } = getOccupiedSlots(prize, records);
  for (const slot of voidedSlots) {
    if (!occupiedSlots.has(slot)) return true;
  }
  if (!voidTimes.length) return false;

  const draws = [];
  for (const rec of records) {
    if (rec?.status !== "VALID" || rec.prizeId !== prize.prizeId) continue;
    if (voidedSlots.has(inferred.get(rec) ?? rec.slotIndex)) continue;
    const time = Date.parse(rec.drawnAt);
    if (Number.isFinite(time)) draws.push(time);
  }
  const pending = chronological(voidTimes);
  let matched = 0;
  for (const time of chronological(draws)) {
    if (time > pending[matched] && ++matched === pending.length) return false;
  }
  return true;
}

function computeQuotaStats({ participants = [], prizes = [], poolQuotas = [], records = [] } = {}) {
  const { byGroupRole, byName } = buildPoolLookup(poolQuotas);

  const excludedTickets = new Set();
  const validByPool = new Map();
  const voidedByPool = new Map();
  const validByPrize = new Map();
  const voidedByPrize = new Map();

  let ftValidTotal = 0;
  let ftValidSmallMedium = 0;
  let ftValidLargeGrand = 0;
  let totalValidWinners = 0;
  let totalVoided = 0;

  for (const record of records) {
    if (!record) continue;
    if (record.ticketNo) {
      excludedTickets.add(record.ticketNo);
    }

    if (record.status === "VALID") {
      totalValidWinners += 1;
      validByPool.set(record.pool, (validByPool.get(record.pool) || 0) + 1);
      validByPrize.set(record.prizeId, (validByPrize.get(record.prizeId) || 0) + 1);

      const poolConfig = byName.get(record.pool);
      if (isFtPool(poolConfig)) {
        ftValidTotal += 1;
        if (LARGE_GRAND_TIERS.has(record.tier)) {
          ftValidLargeGrand += 1;
        } else if (SMALL_MEDIUM_TIERS.has(record.tier)) {
          ftValidSmallMedium += 1;
        }
      }
    } else if (record.status === "VOIDED") {
      totalVoided += 1;
      voidedByPool.set(record.pool, (voidedByPool.get(record.pool) || 0) + 1);
      voidedByPrize.set(record.prizeId, (voidedByPrize.get(record.prizeId) || 0) + 1);
    }
  }

  const participantCounters = new Map();
  for (const poolConfig of poolQuotas) {
    participantCounters.set(poolConfig.pool, {
      totalParticipants: 0,
      eligibleParticipants: 0,
      remainingEligible: 0
    });
  }

  let totalParticipants = 0;
  let totalEligibleParticipants = 0;
  let totalRemainingEligible = 0;

  for (const participant of participants) {
    totalParticipants += 1;
    const matched = byGroupRole.get(makePoolKey(participant.group, participant.role));
    const counter = matched ? participantCounters.get(matched.pool) : null;
    if (counter) counter.totalParticipants += 1;

    if (participant.eligible) {
      totalEligibleParticipants += 1;
      if (counter) counter.eligibleParticipants += 1;
      if (!excludedTickets.has(participant.ticketNo)) {
        totalRemainingEligible += 1;
        if (counter) counter.remainingEligible += 1;
      }
    }
  }

  const poolWarnings = [];
  const pools = poolQuotas.map(poolConfig => {
    const counts = participantCounters.get(poolConfig.pool) || {
      totalParticipants: 0,
      eligibleParticipants: 0,
      remainingEligible: 0
    };
    const validWinners = validByPool.get(poolConfig.pool) || 0;
    const voidedCount = voidedByPool.get(poolConfig.pool) || 0;
    const remainingQuota = Math.max(0, poolConfig.winnerQuota - validWinners);
    const effectiveRemainingQuota = Math.min(remainingQuota, counts.remainingEligible);
    const shortageWarning = counts.remainingEligible < remainingQuota;

    if (shortageWarning) {
      poolWarnings.push({
        pool: poolConfig.pool,
        group: poolConfig.group,
        role: poolConfig.role,
        remainingQuota,
        remainingEligible: counts.remainingEligible,
        effectiveRemainingQuota,
        shortage: remainingQuota - counts.remainingEligible,
        message: `組別「${poolConfig.pool}」剩餘可用人數 (${counts.remainingEligible}) 低於剩餘配額 (${remainingQuota})，實質上限已降為 ${effectiveRemainingQuota}`
      });
    }

    return {
      pool: poolConfig.pool,
      group: poolConfig.group,
      role: poolConfig.role,
      allowedTiers: [...poolConfig.allowedTiers],
      isFt: isFtPool(poolConfig),
      totalParticipants: counts.totalParticipants,
      eligibleParticipants: counts.eligibleParticipants,
      validWinners,
      voidedCount,
      remainingEligible: counts.remainingEligible,
      winnerQuota: poolConfig.winnerQuota,
      remainingQuota,
      effectiveRemainingQuota,
      shortageWarning
    };
  });

  const prizeStats = prizes.map((prize, idx) => {
    const validWinners = validByPrize.get(prize.prizeId) || 0;
    const voidedCount = voidedByPrize.get(prize.prizeId) || 0;
    const remaining = Math.max(0, prize.count - validWinners);
    const nextDrawCount = Math.min(prize.drawCount, remaining);
    const isRedraw = remaining > 0 && voidedCount > 0 && hasUnfilledVoid(prize, records);
    const orderNumber = prizes.length - idx;
    const subItems = Array.isArray(prize.subItems) ? prize.subItems : [];
    const subItemsRaw = typeof prize.subItemsRaw === "string" ? prize.subItemsRaw : "";
    const hasSubItems = subItems.length > 0;
    let status = "pending";
    if (remaining === 0) {
      status = "completed";
    } else if (isRedraw) {
      status = "needs_redraw";
    } else if (validWinners > 0) {
      status = "in_progress";
    }

    return {
      ...prize,
      subItems,
      subItemsRaw,
      hasSubItems,
      orderNumber,
      validWinners,
      voidedCount,
      remaining,
      nextDrawCount,
      isRedraw,
      status
    };
  });

  const ftPools = pools.filter(p => p.isFt);
  const ftLargeGrandPools = ftPools.filter(isLargeGrandEligibleFtPool);
  const ftTotalQuota = ftPools.reduce((sum, p) => sum + p.winnerQuota, 0);
  const ftLargeGrandTotalQuota = ftLargeGrandPools.reduce((sum, p) => sum + p.winnerQuota, 0);
  const ftEffectiveRemainingTotal = ftLargeGrandPools.reduce((sum, p) => sum + p.effectiveRemainingQuota, 0);
  const [, , totalL, totalG] = tierDemand(prizeStats, "count");
  const [, , remainingL, remainingG] = tierDemand(prizeStats, "remaining");
  const totalLargeGrandSlots = totalL + totalG;
  const remainingLargeGrandSlots = remainingL + remainingG;
  const smallMediumCap = computeLargeGrandFtSmallMediumBudget(
    ftLargeGrandPools, totalL, totalG, p => p.winnerQuota
  ) + (ftTotalQuota - ftLargeGrandTotalQuota);
  const smallMediumRemaining = computeLargeGrandFtSmallMediumBudget(
    ftLargeGrandPools, remainingL, remainingG, p => p.effectiveRemainingQuota
  );

  const ft = {
    totalQuota: ftTotalQuota,
    validTotal: ftValidTotal,
    validSmallMedium: ftValidSmallMedium,
    validLargeGrand: ftValidLargeGrand,
    totalLargeGrandSlots,
    remainingLargeGrandSlots,
    smallMediumCap,
    smallMediumRemaining,
    effectiveRemainingTotal: ftEffectiveRemainingTotal,
    safeguardActive: smallMediumRemaining === 0 && remainingLargeGrandSlots > 0
  };

  const totals = {
    totalParticipants,
    eligibleParticipants: totalEligibleParticipants,
    remainingEligible: totalRemainingEligible,
    totalWinnerQuota: pools.reduce((sum, p) => sum + p.winnerQuota, 0),
    totalEffectiveRemainingQuota: pools.reduce((sum, p) => sum + p.effectiveRemainingQuota, 0),
    totalPrizeSlots: prizeStats.reduce((sum, p) => sum + p.count, 0),
    totalValidWinners,
    totalVoided,
    totalRemainingPrizeSlots: prizeStats.reduce((sum, p) => sum + p.remaining, 0)
  };

  return {
    pools,
    ft,
    prizes: prizeStats,
    poolWarnings,
    totals
  };
}

function getValidCountsByPrize(records = []) {
  const counts = new Map();
  for (const record of records) {
    if (record && record.status === "VALID") {
      counts.set(record.prizeId, (counts.get(record.prizeId) || 0) + 1);
    }
  }
  return counts;
}

function findNextPrizeId(prizes = [], records = [], preferredPrizeId = null) {
  if (!Array.isArray(prizes) || prizes.length === 0) return null;
  const validByPrize = getValidCountsByPrize(records);
  const hasRemaining = prize => (validByPrize.get(prize.prizeId) || 0) < prize.count;

  if (preferredPrizeId) {
    const preferred = prizes.find(p => p.prizeId === preferredPrizeId);
    if (preferred && hasRemaining(preferred)) {
      return preferred.prizeId;
    }
  }

  for (let idx = prizes.length - 1; idx >= 0; idx -= 1) {
    if (hasRemaining(prizes[idx])) {
      return prizes[idx].prizeId;
    }
  }

  return null;
}

function selectAdjacentPrizeId(prizes = [], records = [], currentPrizeId = null, direction = 1) {
  if (!Array.isArray(prizes) || prizes.length === 0) return null;
  const validByPrize = getValidCountsByPrize(records);
  const undrawn = [...prizes].reverse().filter(p => (validByPrize.get(p.prizeId) || 0) < p.count);

  if (undrawn.length === 0) return null;

  const currentIdx = undrawn.findIndex(p => p.prizeId === currentPrizeId);
  if (direction === 0) {
    return currentIdx >= 0 ? undrawn[currentIdx].prizeId : undrawn[0].prizeId;
  }

  const step = direction < 0 ? -1 : 1;
  if (currentIdx === -1) {
    return step > 0 ? undrawn[0].prizeId : undrawn[undrawn.length - 1].prizeId;
  }

  const nextIdx = (currentIdx + step + undrawn.length) % undrawn.length;
  return undrawn[nextIdx].prizeId;
}

function defaultIdFactory({ sequence, prizeId }) {
  return `REC-${String(sequence).padStart(4, "0")}-${prizeId}`;
}

function drawForPrize({
  participants = [],
  prizes = [],
  poolQuotas = [],
  records = [],
  prizeId,
  random = Math.random,
  nowIso = () => new Date().toISOString(),
  idFactory = defaultIdFactory
} = {}) {
  const prize = prizes.find(p => p.prizeId === prizeId);
  const validation = validateDataset({ participants, prizes, poolQuotas, existingRecords: records });
  if (!validation.ok) {
    return { ok: false, error: validation.errors.join("；"), drawnRecords: [], records: [...records], poolWarnings: [] };
  }
  const initialStats = computeQuotaStats({ participants, prizes, poolQuotas, records });

  if (!prize) {
    return {
      ok: false,
      error: `找不到獎項：${prizeId}`,
      drawnRecords: [],
      records: [...records],
      stats: initialStats,
      poolWarnings: initialStats.poolWarnings
    };
  }

  const prizeStat = initialStats.prizes.find(p => p.prizeId === prizeId);
  if (!prizeStat || prizeStat.remaining <= 0) {
    return {
      ok: false,
      error: `獎項「${prize.itemName}」已抽完`,
      drawnRecords: [],
      records: [...records],
      stats: initialStats,
      poolWarnings: initialStats.poolWarnings
    };
  }

  const slots = expandPrizeSubItems(prize);
  const { occupiedSlots } = getOccupiedSlots(prize, records);

  const openSlotIndices = [];
  for (let idx = 0; idx < prize.count; idx += 1) {
    if (!occupiedSlots.has(idx)) {
      openSlotIndices.push(idx);
    }
  }

  if (openSlotIndices.length === 0) {
    return {
      ok: false,
      error: `獎項「${prize.itemName}」已抽完`,
      drawnRecords: [],
      records: [...records],
      stats: initialStats,
      poolWarnings: initialStats.poolWarnings
    };
  }

  const target = Math.min(prize.drawCount, openSlotIndices.length);
  const { byGroupRole } = buildPoolLookup(poolQuotas);
  const updatedRecords = [...records];
  const drawnRecords = [];
  const isSmallOrMedium = SMALL_MEDIUM_TIERS.has(prize.tier);
  const targetBit = 1 << TIERS.indexOf(prize.tier);

  for (let slot = 0; slot < target; slot += 1) {
    const slotStats = computeQuotaStats({
      participants,
      prizes,
      poolQuotas,
      records: updatedRecords
    });

    const basePools = slotStats.pools.filter(p =>
      p.effectiveRemainingQuota > 0 && (getEffectivePoolTierMask(p) & targetBit));
    const { demand, supply } = hallCoverage(
      slotStats.pools, tierDemand(slotStats.prizes, "remaining"), p => p.effectiveRemainingQuota
    );

    // Only subsets excluding the drawn tier can lose supply without losing demand.
    const preserves = (bits, mask) =>
      (mask & bits) === 0 || (mask & targetBit) !== 0 || supply[mask] > demand[mask];
    const preferred = basePools.filter(pool => {
      const bits = getEffectivePoolTierMask(pool);
      return preserves(bits, LARGE_BIT) && preserves(bits, GRAND_BIT) &&
        preserves(bits, LARGE_BIT | GRAND_BIT);
    });
    // Even after voids cause shortages, never release reserved FT tickets to Small/Medium.
    const stage1Pools = isSmallOrMedium || preferred.length ? preferred : basePools;
    const stage2 = stage1Pools.filter(pool => {
      const bits = getEffectivePoolTierMask(pool);
      for (let mask = 1; mask <= ALL_TIERS; mask++) {
        if (!preserves(bits, mask)) return false;
      }
      return true;
    });
    const finalPools = stage2.length ? stage2 : stage1Pools;
    const openPools = new Set(finalPools.map(p => p.pool));

    if (openPools.size === 0) {
      break;
    }

    const excludedTickets = new Set(updatedRecords.map(rec => rec.ticketNo));
    const excludedParticipants = new Set(updatedRecords.map(rec => rec.participantId));
    const candidates = [];

    for (const participant of participants) {
      if (!participant.eligible) continue;
      if (excludedTickets.has(participant.ticketNo) || excludedParticipants.has(participant.participantId)) continue;
      const poolConfig = byGroupRole.get(makePoolKey(participant.group, participant.role));
      if (!poolConfig || !openPools.has(poolConfig.pool)) continue;
      candidates.push({ participant, pool: poolConfig.pool });
    }

    if (candidates.length === 0) {
      break;
    }

    const rawRand = Number(random());
    const clampedRand = Number.isFinite(rawRand) ? Math.max(0, Math.min(0.999999999999, rawRand)) : 0;
    const pickIdx = Math.min(candidates.length - 1, Math.floor(clampedRand * candidates.length));
    const chosen = candidates[pickIdx];

    const assignedSlotIndex = openSlotIndices[slot];
    const assignedSubItem = slots[assignedSlotIndex] || "";

    const record = {
      recordId: idFactory({
        sequence: updatedRecords.length + 1,
        prizeId: prize.prizeId,
        slot
      }),
      prizeId: prize.prizeId,
      label: prize.label || "",
      itemName: prize.itemName,
      subItem: assignedSubItem,
      slotIndex: assignedSlotIndex,
      tier: prize.tier,
      ticketNo: chosen.participant.ticketNo,
      participantId: chosen.participant.participantId,
      name: chosen.participant.name,
      department: chosen.participant.department || "",
      pool: chosen.pool,
      status: "VALID",
      drawnAt: nowIso(),
      voidedAt: null
    };

    drawnRecords.push(record);
    updatedRecords.push(record);
  }

  const finalStats = computeQuotaStats({
    participants,
    prizes,
    poolQuotas,
    records: updatedRecords
  });

  if (drawnRecords.length === 0) {
    return {
      ok: false,
      error: "目前沒有符合資格與配額條件的候選參加者（請檢查組別配額或缺人警示）",
      drawnRecords: [],
      records: updatedRecords,
      stats: finalStats,
      poolWarnings: finalStats.poolWarnings
    };
  }

  return {
    ok: true,
    drawnRecords,
    records: updatedRecords,
    stats: finalStats,
    poolWarnings: finalStats.poolWarnings
  };
}

function voidWinnerRecord({ records = [], recordId, nowIso = () => new Date().toISOString() } = {}) {
  const idx = records.findIndex(rec => rec && rec.recordId === recordId);
  if (idx === -1) {
    return {
      ok: false,
      error: `找不到得獎紀錄：${recordId}`,
      records: [...records]
    };
  }

  const target = records[idx];
  if (target.status !== "VALID") {
    return {
      ok: false,
      error: `得獎紀錄 ${recordId} 已為 ${target.status} 狀態，無法重複作廢`,
      records: [...records]
    };
  }

  const voidedRecord = {
    ...target,
    status: "VOIDED",
    voidedAt: nowIso()
  };

  const updatedRecords = records.map((rec, i) => (i === idx ? voidedRecord : rec));

  return {
    ok: true,
    voidedRecord,
    records: updatedRecords,
    prizeId: voidedRecord.prizeId
  };
}

module.exports = {
  MAX_PRIZE_COUNT,
  TIERS,
  LARGE_GRAND_TIERS,
  SMALL_MEDIUM_TIERS,
  isFtPool,
  resolvePool,
  expandPrizeSubItems,
  validateDataset,
  computeQuotaStats,
  findNextPrizeId,
  selectAdjacentPrizeId,
  drawForPrize,
  voidWinnerRecord
};
