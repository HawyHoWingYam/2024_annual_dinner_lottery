const express = require("express");
const bodyParser = require("body-parser");
const path = require("path");
const fs = require("fs");
const os = require("os");
const chokidar = require("chokidar");
const opn = require("opn");

const csvData = require("./csvData");
const help = require("./help");
const mediaStore = require("./mediaStore");
const showController = require("./showController");
const ttsModule = require("./ttsService");
const avatarBridgeModule = require("./avatarBridge");
const {
  validateDataset,
  computeQuotaStats,
  findNextPrizeId,
  selectAdjacentPrizeId,
  drawForPrize,
  voidWinnerRecord
} = require("../product/src/lottery/lotteryEngine.cjs");

const CSV_KINDS = new Set(["participants", "prizes", "pool_quotas", "awards"]);

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const iface of Object.values(interfaces)) {
    if (!Array.isArray(iface)) continue;
    for (const alias of iface) {
      if (alias.family === "IPv4" && !alias.internal) {
        return alias.address;
      }
    }
  }
  return "127.0.0.1";
}

function sortRecordsNewestFirst(records = []) {
  return records
    .map((rec, idx) => ({ rec, idx }))
    .sort((a, b) => {
      const ta = String(a.rec?.drawnAt || "");
      const tb = String(b.rec?.drawnAt || "");
      if (ta !== tb) return tb.localeCompare(ta);
      return b.idx - a.idx;
    })
    .map(item => item.rec);
}

function parseCsvByKind(kind, csvText) {
  if (kind === "participants") return csvData.parseParticipantsCsv(csvText);
  if (kind === "prizes") return csvData.parsePrizesCsv(csvText);
  if (kind === "pool_quotas") return csvData.parsePoolQuotasCsv(csvText);
  if (kind === "awards") return csvData.parseAwardsCsv(csvText);
  return { rows: [], errors: [`不支援的 CSV 類型：${kind}`] };
}

function formatSubItemsCell(row) {
  if (typeof row?.subItemsRaw === "string") {
    return row.subItemsRaw;
  }
  if (Array.isArray(row?.subItems) && row.subItems.length > 0) {
    if (row.subItems.length === 1 && row.subItems[0].quantity === row.count) {
      return row.subItems[0].name;
    }
    return row.subItems.map(item => `${item.name}:${item.quantity}`).join("|");
  }
  return "";
}

function formatRowsAsBomCsv(kind, rows) {
  if (kind === "participants") {
    return csvData.formatCsv(
      csvData.CSV_HEADERS.participants,
      rows.map(r => [
        r.ticketNo,
        r.participantId,
        r.name,
        r.department,
        r.group,
        r.role,
        r.eligible ? "Y" : "N"
      ]),
      { bom: true }
    );
  }
  if (kind === "prizes") {
    return csvData.formatCsv(
      csvData.CSV_HEADERS.prizes,
      rows.map(r => [
        r.prizeId,
        r.label || "",
        r.itemName,
        formatSubItemsCell(r),
        r.tier,
        r.count,
        r.drawCount
      ]),
      { bom: true }
    );
  }
  if (kind === "pool_quotas") {
    return csvData.formatCsv(
      csvData.CSV_HEADERS.pool_quotas,
      rows.map(r => [
        r.pool,
        r.group,
        r.role,
        r.winnerQuota,
        Array.isArray(r.allowedTiers) ? r.allowedTiers.join("|") : ""
      ]),
      { bom: true }
    );
  }
  if (kind === "awards") {
    return csvData.formatCsv(
      csvData.CSV_HEADERS.awards,
      rows.map(r => [
        r.sectionId,
        r.sectionTitle,
        r.subtitle || "",
        r.name,
        r.department || "",
        r.note || "",
        r.perPage !== null && r.perPage !== undefined ? r.perPage : "",
        r.videoFile || ""
      ]),
      { bom: true }
    );
  }
  throw new Error(`不支援的 CSV 類型：${kind}`);
}

function datasetFingerprint(ds) {
  return JSON.stringify({
    participants: ds.participants,
    prizes: ds.prizes,
    poolQuotas: ds.poolQuotas
  });
}

function resolveCanonicalDir(targetPath) {
  const resolved = path.resolve(targetPath);
  const realpath =
    typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
  try {
    return realpath(resolved);
  } catch (_) {
    try {
      const parent = path.dirname(resolved);
      if (parent && parent !== resolved) {
        return path.join(realpath(parent), path.basename(resolved));
      }
    } catch (_) {
      // Fall back to path.resolve
    }
    return resolved;
  }
}

function createApp({
  dataDir = path.join(__dirname, "data"),
  cacheDir = path.join(__dirname, "cache"),
  staticDir,
  watchFiles = false,
  random = Math.random,
  ttsService,
  avatarBridge,
  live2dStudioUrl = avatarBridgeModule.DEFAULT_STUDIO_URL,
  awardInterWinnerPauseMs = 420,
  lotteryCongratsDelayMs = 4700
} = {}) {
  const resolvedDataDir = resolveCanonicalDir(dataDir);
  const resolvedCacheDir = resolveCanonicalDir(cacheDir);
  const resolvedVideosDir = path.join(resolvedDataDir, "videos");
  const resolvedAudioCacheDir = path.join(resolvedDataDir, "audio_cache");
  const activeTtsService =
    ttsService || ttsModule.createTtsService({ cacheDir: resolvedAudioCacheDir });
  const activeAvatarBridge =
    avatarBridge || avatarBridgeModule.createAvatarBridge({ studioUrl: live2dStudioUrl });
  const hasExplicitStaticDir = Boolean(staticDir);
  const resolvedStaticDir = hasExplicitStaticDir ? path.resolve(staticDir) : process.cwd();
  const fallbackDistDir = path.resolve(__dirname, "..", "product", "dist");

  const app = express();

  let dataset = csvData.loadDataFiles(resolvedDataDir);
  let awardsDataset = csvData.loadAwardsFile(resolvedDataDir);
  let mediaConfig = mediaStore.loadMediaConfig(resolvedCacheDir);
  let state = help.loadState(resolvedCacheDir);
  let showState = showController.createDefaultShowState();
  state.selectedPrizeId = findNextPrizeId(dataset.prizes, state.records, state.selectedPrizeId);

  const sseClients = new Set();
  const sseHeartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": ping\n\n");
      } catch (_) {
        sseClients.delete(res);
      }
    }
  }, 20000);
  if (typeof sseHeartbeat.unref === "function") {
    sseHeartbeat.unref();
  }

  function broadcastSse(eventName, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch (_) {
        sseClients.delete(res);
      }
    }
  }

  function broadcastStateChange(reason = "update") {
    broadcastSse("update", {
      reason,
      version: state.version,
      showSeq: showState.showSeq
    });
  }

  let speechSequenceToken = 0;
  let speechTimer = null;
  let lotteryRevealTimer = null;
  let speechCueSeq = 0;

  function clearSpeechTimers() {
    if (speechTimer) {
      clearTimeout(speechTimer);
      speechTimer = null;
    }
    if (lotteryRevealTimer) {
      clearTimeout(lotteryRevealTimer);
      lotteryRevealTimer = null;
    }
  }

  function cancelActiveSpeech({ interruptAvatar = true, clearHighlight = true } = {}) {
    speechSequenceToken += 1;
    clearSpeechTimers();
    if (clearHighlight && (showState.avatar.activeAwardHighlightIndex !== -1 || showState.avatar.speakingText)) {
      const updated = showController.applyAvatarControl(showState, {
        action: "set-award-highlight",
        index: -1,
        text: ""
      });
      if (updated.ok) {
        showState = updated.showState;
      }
    }
    if (interruptAvatar) {
      activeAvatarBridge.interrupt().catch(() => {});
      broadcastSse("avatar-interrupt", { showSeq: showState.showSeq });
    }
  }

  function buildPropsMap(activeProps = []) {
    return avatarBridgeModule.buildAvatarPartsPatch(activeProps);
  }

  let live2dHealthProbeInFlight = false;

  function resolveLive2dOnlineFlag() {
    const cached = activeAvatarBridge.getCachedStatus();
    return cached && cached.checkedAt > 0 ? Boolean(cached.online) : null;
  }

  function refreshLive2dHealthInBackground() {
    if (live2dHealthProbeInFlight) return;
    const cached = activeAvatarBridge.getCachedStatus();
    if (cached && cached.checkedAt > 0 && Date.now() - cached.checkedAt < 3500) return;
    const prevOnline = resolveLive2dOnlineFlag();
    live2dHealthProbeInFlight = true;
    activeAvatarBridge
      .checkStatus({ timeoutMs: 450 })
      .then(next => {
        if (Boolean(next.online) !== prevOnline) {
          broadcastStateChange("avatar-health");
        }
      })
      .catch(() => {})
      .finally(() => {
        live2dHealthProbeInFlight = false;
      });
  }

  async function dispatchAvatarCue({
    clipKey = "",
    text = "",
    expression = "happy",
    props = [],
    motionPreset = "award_announce",
    silent = false,
    synthesizeIfMissing = false
  } = {}) {
    const manuallyHidden =
      showState.avatar.mode === "manual" && showState.avatar.slotOverride === "hidden";
    if (!showState.avatar.enabled || manuallyHidden || showState.video.active) {
      return { ok: false, suppressed: true, durationMs: 0 };
    }

    const voiceId = showState.avatar.voiceId;
    let clip = null;
    if (!silent && text) {
      clip = activeTtsService.resolveCachedClip({ voiceId, clipKey, text });
      if (!clip && synthesizeIfMissing) {
        try {
          clip = await activeTtsService.synthesizeToCache({
            voiceId,
            clipKey,
            text,
            timeoutMs: 4500
          });
        } catch (err) {
          console.warn("[avatar-tts] On-demand synthesis fallback:", err.message || err);
        }
      }
    }

    const perfRes = await activeAvatarBridge.perform({
      mode: "interrupt",
      expression,
      props: buildPropsMap(props),
      text: silent ? "" : text,
      audioBuffer: clip ? clip.buffer : null,
      audioMime: clip ? clip.audioMime : "audio/mpeg",
      motionPreset
    });

    const durationMs = clip ? clip.durationMs : (text && !silent ? 1400 : 600);

    // If Live2D (:5173) is offline, send fallback audio URL over SSE so Stage HTML5 audio still reads the line!
    if (!silent && clip && !perfRes.ok) {
      speechCueSeq += 1;
      const relPath = path.relative(activeTtsService.cacheDir, clip.filePath).split(path.sep).join("/");
      if (!relPath.startsWith("..")) {
        broadcastSse("avatar-speech", {
          cueSeq: speechCueSeq,
          text,
          audioUrl: `/api/avatar/audio/${encodeURI(relPath)}`,
          durationMs
        });
      }
    }

    return { ok: true, durationMs, live2dOnline: Boolean(perfRes.ok), hasAudio: Boolean(clip) };
  }

  function startAwardSpeechForCurrentState() {
    cancelActiveSpeech({ interruptAvatar: true, clearHighlight: true });
    if (
      showState.stageMode !== "award" ||
      !showState.avatar.enabled ||
      showState.avatar.awardPresenterMode !== "aimc" ||
      showState.video.active
    ) {
      return;
    }

    const activeView = showController.buildAwardStageView(awardsDataset.sections, showState.award);
    if (!activeView) return;

    const myToken = speechSequenceToken;

    if (activeView.step === "cover") {
      const coverText = ttsModule.buildAwardCoverScript(activeView);
      const coverKey = ttsModule.buildAwardCoverKey(activeView.sectionId);
      void dispatchAvatarCue({
        clipKey: coverKey,
        text: coverText,
        expression: "happy",
        props: ["prop_matsuri_fan"],
        motionPreset: "greet_wave",
        synthesizeIfMissing: false
      });
      return;
    }

    const winners = Array.isArray(activeView.winners) ? activeView.winners : [];
    if (winners.length === 0) return;

    const runWinnerStep = async idx => {
      if (myToken !== speechSequenceToken) return;
      if (
        showState.stageMode !== "award" ||
        !showState.avatar.enabled ||
        showState.avatar.awardPresenterMode !== "aimc" ||
        showState.video.active
      ) {
        return;
      }

      if (idx >= winners.length) {
        const cleared = showController.applyAvatarControl(showState, {
          action: "set-award-highlight",
          index: -1,
          text: ""
        });
        if (cleared.ok && cleared.showState !== showState) {
          showState = cleared.showState;
          broadcastStateChange("award-page-speech-done");
        }
        return;
      }

      const winner = winners[idx];
      const globalIdx = (activeView.globalStartIndex || 0) + idx;
      const line = ttsModule.buildAwardWinnerScript(winner);
      const clipKey = ttsModule.buildAwardWinnerKey(activeView.sectionId, globalIdx, winner);

      const hl = showController.applyAvatarControl(showState, {
        action: "set-award-highlight",
        index: idx,
        text: line
      });
      if (hl.ok) {
        showState = hl.showState;
        broadcastStateChange("award-highlight");
      }

      const cueRes = await dispatchAvatarCue({
        clipKey,
        text: line,
        expression: "happy",
        props: activeView.perPage === 1 ? ["prop_golden_onigiri"] : [],
        motionPreset: "award_announce",
        synthesizeIfMissing: false
      });

      if (myToken !== speechSequenceToken) return;
      const waitMs = Math.max(200, (cueRes.durationMs || 1200) + awardInterWinnerPauseMs);
      speechTimer = setTimeout(() => {
        speechTimer = null;
        void runWinnerStep(idx + 1);
      }, waitMs);
      if (typeof speechTimer.unref === "function") {
        speechTimer.unref();
      }
    };

    void runWinnerStep(0);
  }

  function triggerLotteryDrawAvatarCues(prizeInfo, winnerCount) {
    cancelActiveSpeech({ interruptAvatar: true, clearHighlight: true });
    if (!showState.avatar.enabled || showState.video.active) return;

    const myToken = speechSequenceToken;
    const silent = Boolean(showState.avatar.lotteryVoiceMuted);
    const openKey = prizeInfo.isRedraw
      ? `lottery_redraw_${prizeInfo.prizeId}`
      : `lottery_open_${prizeInfo.prizeId}`;
    const openText = ttsModule.buildLotteryOpenScript(prizeInfo);

    void dispatchAvatarCue({
      clipKey: openKey,
      text: openText,
      expression: "starry",
      props: ["prop_matsuri_fan"],
      motionPreset: "roof_open_hype",
      silent
    });

    if (lotteryCongratsDelayMs <= 0) return;
    lotteryRevealTimer = setTimeout(() => {
      lotteryRevealTimer = null;
      if (myToken !== speechSequenceToken) return;
      if (!showState.avatar.enabled || showState.video.active || showState.stageMode !== "lottery") return;
      const congratsKey =
        winnerCount === 1
          ? `lottery_congrats_single_${prizeInfo.prizeId}`
          : `lottery_congrats_multi_${prizeInfo.prizeId}`;
      const congratsText = ttsModule.buildLotteryCongratsScript(prizeInfo, winnerCount);
      void dispatchAvatarCue({
        clipKey: congratsKey,
        text: congratsText,
        expression: "happy",
        props: winnerCount === 1 ? ["prop_golden_onigiri"] : [],
        motionPreset: "congrats_bow",
        silent: Boolean(showState.avatar.lotteryVoiceMuted)
      });
    }, lotteryCongratsDelayMs);
    if (typeof lotteryRevealTimer.unref === "function") {
      lotteryRevealTimer.unref();
    }
  }

  function getCurrentPlaylist() {
    const playlist = mediaStore.buildVideoPlaylist(resolvedVideosDir, mediaConfig);
    showState = showController.reconcileVideoStateWithPlaylist(showState, playlist);
    return playlist;
  }

  function computeCurrentHealth(candidate = dataset, loadErrors = dataset.allErrors) {
    const validation = validateDataset({
      participants: candidate.participants,
      prizes: candidate.prizes,
      poolQuotas: candidate.poolQuotas,
      existingRecords: state.records
    });

    if (Array.isArray(loadErrors) && loadErrors.length > 0) {
      return {
        ...validation,
        ok: false,
        checks: [
          {
            key: "csv_parse",
            label: "CSV 檔案讀取與解析",
            actual: `${loadErrors.length} 項錯誤`,
            expected: "三份 CSV 皆能正確解析",
            status: "ERROR",
            detail: loadErrors.join("；")
          },
          ...validation.checks
        ],
        errors: [...loadErrors, ...validation.errors]
      };
    }

    return validation;
  }

  function buildStageState() {
    const health = computeCurrentHealth();
    const stats = computeQuotaStats({
      participants: dataset.participants,
      prizes: dataset.prizes,
      poolQuotas: dataset.poolQuotas,
      records: state.records
    });

    const effectiveSelectedId = findNextPrizeId(
      dataset.prizes,
      state.records,
      state.selectedPrizeId
    );
    state.selectedPrizeId = effectiveSelectedId;

    const undrawnCount = stats.prizes.filter(p => p.remaining > 0).length;
    const allCompleted = dataset.prizes.length > 0 && undrawnCount === 0;
    const selectedPrizeStat = effectiveSelectedId
      ? stats.prizes.find(p => p.prizeId === effectiveSelectedId) || null
      : null;

    const nextPrize = selectedPrizeStat
      ? {
          prizeId: selectedPrizeStat.prizeId,
          displayLabel: selectedPrizeStat.label || "",
          itemName: selectedPrizeStat.itemName,
          count: selectedPrizeStat.count,
          validCount: selectedPrizeStat.validWinners,
          remaining: selectedPrizeStat.remaining,
          nextDrawCount: selectedPrizeStat.nextDrawCount,
          isRedraw: Boolean(selectedPrizeStat.isRedraw)
        }
      : null;

    const playlist = getCurrentPlaylist();
    const activeAward =
      showState.stageMode === "award"
        ? showController.buildAwardStageView(awardsDataset.sections, showState.award)
        : null;
    const effectiveStageMode = activeAward ? "award" : "lottery";

    return {
      version: state.version,
      showSeq: showState.showSeq,
      stageMode: effectiveStageMode,
      selectedPrizeId: effectiveSelectedId,
      nextPrize,
      undrawnCount,
      allCompleted,
      healthOk: Boolean(health.ok),
      award: activeAward,
      video: showController.buildStageVideoView(showState, playlist),
      avatar: showController.buildStageAvatarView(showState, {
        studioUrl: activeAvatarBridge.studioUrl,
        live2dOnline: resolveLive2dOnlineFlag()
      })
    };
  }

  function buildAdminState() {
    const health = computeCurrentHealth();
    const stats = computeQuotaStats({
      participants: dataset.participants,
      prizes: dataset.prizes,
      poolQuotas: dataset.poolQuotas,
      records: state.records
    });

    const effectiveSelectedId = findNextPrizeId(
      dataset.prizes,
      state.records,
      state.selectedPrizeId
    );
    state.selectedPrizeId = effectiveSelectedId;

    const playlist = getCurrentPlaylist();
    const availableVideos = new Set(playlist.map(item => item.filename));
    const activeAward =
      showState.stageMode === "award"
        ? showController.buildAwardStageView(awardsDataset.sections, showState.award)
        : null;
    const effectiveStageMode = activeAward ? "award" : "lottery";

    const awardSections = awardsDataset.sections.map(section => {
      const perPage =
        Number.isInteger(section.perPage) && section.perPage > 0
          ? section.perPage
          : showController.DEFAULT_AWARD_PER_PAGE;
      const totalPages = Math.max(1, showController.paginateWinners(section.winners, perPage).length);
      const videoFile = section.videoFile || "";
      return {
        sectionId: section.sectionId,
        title: section.title,
        subtitle: section.subtitle || "",
        perPage,
        customPerPage: section.perPage,
        totalWinners: section.winners.length,
        totalPages,
        videoFile,
        videoAvailable: videoFile ? availableVideos.has(videoFile) : false,
        presented: showState.award.presentedSectionIds.includes(section.sectionId),
        isActive: effectiveStageMode === "award" && showState.award.activeSectionId === section.sectionId,
        winners: section.winners
      };
    });

    const missingAwardVideos = awardSections
      .filter(sec => sec.videoFile && !sec.videoAvailable)
      .map(sec => ({ sectionId: sec.sectionId, title: sec.title, videoFile: sec.videoFile }));

    return {
      version: state.version,
      showSeq: showState.showSeq,
      stageMode: effectiveStageMode,
      selectedPrizeId: effectiveSelectedId,
      hasHistory: state.records.length > 0,
      health,
      stats,
      records: sortRecordsNewestFirst(state.records),
      datasetSummary: {
        participants: stats.totals.totalParticipants,
        eligible: stats.totals.eligibleParticipants,
        prizes: dataset.prizes.length,
        totalSlots: stats.totals.totalPrizeSlots
      },
      awards: {
        exists: awardsDataset.exists,
        errors: awardsDataset.errors,
        totalWinners: awardsDataset.rows.length,
        sections: awardSections,
        presentedSectionIds: showState.award.presentedSectionIds,
        active: activeAward,
        missingVideos: missingAwardVideos
      },
      videos: {
        items: playlist,
        active: showController.buildStageVideoView(showState, playlist),
        telemetry: showState.telemetry
      },
      avatar: {
        ...showController.buildStageAvatarView(showState, {
          studioUrl: activeAvatarBridge.studioUrl,
          live2dOnline: resolveLive2dOnlineFlag()
        }),
        live2dHealth: activeAvatarBridge.getCachedStatus(),
        voices: ttsModule.listVoiceProfiles(),
        soundboard: ttsModule.SOUNDBOARD_PRESETS,
        cacheCoverage: activeTtsService.inspectCacheCoverage({
          voiceId: showState.avatar.voiceId,
          awardsSections: awardsDataset.sections,
          prizes: dataset.prizes
        })
      }
    };
  }

  function validateCsvCandidate(kind, csvText) {
    if (kind === "awards") {
      const parsed = csvData.parseAwardsCsv(csvText);
      const parseErrors = parsed.errors || [];
      const playlist = getCurrentPlaylist();
      const availableVideos = new Set(playlist.map(item => item.filename));
      const missingVideos = [];
      for (const sec of parsed.sections || []) {
        if (sec.videoFile && !availableVideos.has(sec.videoFile)) {
          missingVideos.push(`${sec.title}（${sec.videoFile}）`);
        }
      }
      const checks = [
        {
          key: "awards_parse",
          label: "頒獎 CSV 結構與欄位解析",
          actual: parseErrors.length === 0 ? `${parsed.sections.length} 個部分 / ${parsed.rows.length} 位得獎人` : `${parseErrors.length} 項錯誤`,
          expected: "格式正確且至少 1 筆得獎人",
          status: parseErrors.length === 0 ? "PASS" : "ERROR",
          detail: parseErrors.length === 0 ? "完全獨立於抽獎池與組別配額，套用後即時生效" : parseErrors.join("；")
        },
        {
          key: "awards_linked_videos",
          label: "選填關聯影片檔案檢查",
          actual: missingVideos.length === 0 ? "全部就緒或未設定" : `${missingVideos.length} 支影片尚未上傳`,
          expected: "關聯影片存在於 server/data/videos/",
          status: missingVideos.length === 0 ? "PASS" : "WARN",
          detail:
            missingVideos.length === 0
              ? "所有已填寫的關聯影片皆可於控台一鍵同步播放"
              : `以下關聯影片尚未出現在影片清單中（仍可先套用名單，稍後再上傳影片）：${missingVideos.join("、")}`
        }
      ];
      return {
        ok: parseErrors.length === 0,
        kind,
        blockedByHistory: false,
        parseErrors,
        previewHeaders: csvData.CSV_HEADERS.awards,
        previewRows: parsed.rows.slice(0, 20),
        totalRowCount: parsed.rows.length,
        sectionCount: parsed.sections.length,
        health: {
          ok: parseErrors.length === 0,
          checks,
          errors: parseErrors,
          warnings: missingVideos.length > 0 ? [`關聯影片尚未上傳：${missingVideos.join("、")}`] : []
        },
        parsedRows: parsed.rows,
        parsedSections: parsed.sections
      };
    }

    const parsed = parseCsvByKind(kind, csvText);
    const hasHistory = state.records.length > 0;
    const blockedByHistory = hasHistory && (kind === "participants" || kind === "pool_quotas");

    const candidate = {
      participants: kind === "participants" ? parsed.rows : dataset.participants,
      prizes: kind === "prizes" ? parsed.rows : dataset.prizes,
      poolQuotas: kind === "pool_quotas" ? parsed.rows : dataset.poolQuotas
    };

    const otherLoadErrors = [
      ...(kind !== "participants"
        ? (dataset.errors?.participants || []).map(msg => `[participants.csv] ${msg}`)
        : []),
      ...(kind !== "prizes"
        ? (dataset.errors?.prizes || []).map(msg => `[prizes.csv] ${msg}`)
        : []),
      ...(kind !== "pool_quotas"
        ? (dataset.errors?.pool_quotas || []).map(msg => `[pool_quotas.csv] ${msg}`)
        : [])
    ];

    const health = computeCurrentHealth(candidate, otherLoadErrors);
    const parseErrors = parsed.errors || [];
    const ok = !blockedByHistory && parseErrors.length === 0 && health.ok;

    return {
      ok,
      kind,
      blockedByHistory,
      parseErrors,
      previewHeaders: csvData.CSV_HEADERS[kind],
      previewRows: parsed.rows.slice(0, 20),
      totalRowCount: parsed.rows.length,
      health,
      parsedRows: parsed.rows
    };
  }

  function persistState({ writeAudit = false } = {}) {
    help.saveStateAtomic(resolvedCacheDir, state);
    if (writeAudit) {
      help.writeAuditCsv(resolvedCacheDir, state.records);
    }
  }

  // Body parsers (5MB limit for CSV uploads)
  app.use(bodyParser.json({ limit: "5mb" }));
  app.use(bodyParser.urlencoded({ extended: true, limit: "5mb" }));

  // Handle malformed JSON cleanly under /api
  app.use((err, req, res, next) => {
    if (err && err.type === "entity.parse.failed" && req.path.startsWith("/api")) {
      return res.status(400).json({ ok: false, error: "無效的 JSON 請求內容" });
    }
    return next(err);
  });

  // Scoped CORS headers for /api routes ONLY (never force Content-Type globally)
  app.use("/api", (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Requested-With, X-File-Name");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    return next();
  });

  const apiRouter = express.Router();

  // 0. GET /api/events — real-time SSE stream for instant Stage <-> Admin sync
  apiRouter.get("/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }
    sseClients.add(res);
    res.write(
      `event: connected\ndata: ${JSON.stringify({
        version: state.version,
        showSeq: showState.showSeq
      })}\n\n`
    );
    req.on("close", () => {
      sseClients.delete(res);
    });
  });

  // 1. GET /api/state?view=stage|admin
  apiRouter.get("/state", (req, res) => {
    refreshLive2dHealthInBackground();
    const view = String(req.query.view || "stage").trim().toLowerCase();
    if (view === "admin") {
      return res.json(buildAdminState());
    }
    return res.json(buildStageState());
  });

  // 2. POST /api/draw
  apiRouter.post("/draw", (req, res) => {
    const health = computeCurrentHealth();
    if (!health.ok) {
      return res.status(400).json({
        ok: false,
        error: `設定檔健康檢查未通過：${health.errors.join("；")}`,
        health
      });
    }

    const requestedPrizeId =
      req.body && typeof req.body.prizeId === "string" && req.body.prizeId.trim()
        ? req.body.prizeId.trim()
        : null;

    const targetPrizeId =
      requestedPrizeId || findNextPrizeId(dataset.prizes, state.records, state.selectedPrizeId);

    if (!targetPrizeId) {
      return res.status(400).json({ ok: false, error: "所有獎項均已抽完" });
    }

    const statsBefore = computeQuotaStats({
      participants: dataset.participants,
      prizes: dataset.prizes,
      poolQuotas: dataset.poolQuotas,
      records: state.records
    });
    const prizeBefore = statsBefore.prizes.find(p => p.prizeId === targetPrizeId);
    if (!prizeBefore) {
      return res.status(400).json({ ok: false, error: `找不到獎項：${targetPrizeId}` });
    }
    if (prizeBefore.remaining <= 0) {
      return res.status(400).json({ ok: false, error: `獎項「${prizeBefore.itemName}」已抽完` });
    }

    const drawResult = drawForPrize({
      participants: dataset.participants,
      prizes: dataset.prizes,
      poolQuotas: dataset.poolQuotas,
      records: state.records,
      prizeId: targetPrizeId,
      random
    });

    if (!drawResult.ok || drawResult.drawnRecords.length === 0) {
      return res.status(400).json({
        ok: false,
        error: drawResult.error || "無法抽出符合資格的得獎者"
      });
    }

    state.records = drawResult.records;
    state.selectedPrizeId = findNextPrizeId(dataset.prizes, state.records, null);
    state.version += 1;
    persistState({ writeAudit: true });
    const drawnPrizeMeta = {
      prizeId: prizeBefore.prizeId,
      displayLabel: prizeBefore.label || "",
      itemName: prizeBefore.itemName,
      isRedraw: Boolean(prizeBefore.isRedraw)
    };
    triggerLotteryDrawAvatarCues(drawnPrizeMeta, drawResult.drawnRecords.length);
    broadcastStateChange("draw");

    return res.json({
      ok: true,
      version: state.version,
      prize: drawnPrizeMeta,
      winners: drawResult.drawnRecords.map(rec => ({
        recordId: rec.recordId,
        name: rec.name,
        department: rec.department,
        subItem: rec.subItem || ""
      })),
      state: buildStageState()
    });
  });

  // 3. POST /api/stage/select-prize
  apiRouter.post("/stage/select-prize", (req, res) => {
    const body = req.body || {};
    const stats = computeQuotaStats({
      participants: dataset.participants,
      prizes: dataset.prizes,
      poolQuotas: dataset.poolQuotas,
      records: state.records
    });

    let nextPrizeId = null;

    if (typeof body.prizeId === "string" && body.prizeId.trim()) {
      const targetId = body.prizeId.trim();
      const targetStat = stats.prizes.find(p => p.prizeId === targetId);
      if (!targetStat) {
        return res.status(400).json({ ok: false, error: `找不到獎項：${targetId}` });
      }
      if (targetStat.remaining <= 0) {
        return res.status(400).json({
          ok: false,
          error: `獎項「${targetStat.itemName}」已抽完`
        });
      }
      nextPrizeId = targetId;
    } else if (body.direction !== undefined) {
      const dir = Number(body.direction);
      if (!Number.isInteger(dir) || (dir !== 1 && dir !== -1 && dir !== 0)) {
        return res.status(400).json({ ok: false, error: "direction 必須為 1 或 -1" });
      }
      const currentId = findNextPrizeId(dataset.prizes, state.records, state.selectedPrizeId);
      nextPrizeId = selectAdjacentPrizeId(dataset.prizes, state.records, currentId, dir);
      if (!nextPrizeId) {
        return res.status(400).json({ ok: false, error: "目前沒有可選擇的未抽完獎項" });
      }
    } else {
      return res.status(400).json({ ok: false, error: "請提供 direction 或 prizeId" });
    }

    state.selectedPrizeId = nextPrizeId;
    state.version += 1;
    persistState({ writeAudit: false });
    broadcastStateChange("select-prize");

    return res.json({
      ok: true,
      state: buildStageState()
    });
  });

  // 4. POST /api/admin/select-prize
  apiRouter.post("/admin/select-prize", (req, res) => {
    const prizeId =
      req.body && typeof req.body.prizeId === "string" ? req.body.prizeId.trim() : "";
    if (!prizeId) {
      return res.status(400).json({ ok: false, error: "請提供 prizeId" });
    }

    const stats = computeQuotaStats({
      participants: dataset.participants,
      prizes: dataset.prizes,
      poolQuotas: dataset.poolQuotas,
      records: state.records
    });
    const targetStat = stats.prizes.find(p => p.prizeId === prizeId);
    if (!targetStat) {
      return res.status(400).json({ ok: false, error: `找不到獎項：${prizeId}` });
    }
    if (targetStat.remaining <= 0) {
      return res.status(400).json({
        ok: false,
        error: `獎項「${targetStat.itemName}」已抽完，無法設為下一輪`
      });
    }

    state.selectedPrizeId = prizeId;
    state.version += 1;
    persistState({ writeAudit: false });
    broadcastStateChange("admin-select-prize");

    return res.json({
      ok: true,
      state: buildAdminState()
    });
  });

  // 5. POST /api/admin/void
  apiRouter.post("/admin/void", (req, res) => {
    const recordId =
      req.body && typeof req.body.recordId === "string" ? req.body.recordId.trim() : "";
    const selectForRedraw = Boolean(req.body && req.body.selectForRedraw);

    if (!recordId) {
      return res.status(400).json({ ok: false, error: "請提供 recordId" });
    }

    const result = voidWinnerRecord({
      records: state.records,
      recordId
    });

    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }

    state.records = result.records;
    if (selectForRedraw || state.selectedPrizeId === null) {
      state.selectedPrizeId = result.prizeId;
    } else {
      state.selectedPrizeId = findNextPrizeId(
        dataset.prizes,
        state.records,
        state.selectedPrizeId
      );
    }
    state.version += 1;
    persistState({ writeAudit: true });
    if (showState.avatar.enabled && !showState.video.active && showState.stageMode === "lottery") {
      const voidPreset = ttsModule.SOUNDBOARD_PRESETS.find(p => p.id === "void_redraw");
      void dispatchAvatarCue({
        clipKey: "soundboard_void_redraw",
        text: voidPreset ? voidPreset.text : "",
        expression: "pout",
        props: ["prop_void_sweat"],
        motionPreset: "void_shrug",
        silent: Boolean(showState.avatar.lotteryVoiceMuted)
      });
    }
    broadcastStateChange("void");

    return res.json({
      ok: true,
      voidedRecord: result.voidedRecord,
      state: buildAdminState()
    });
  });

  // 6. POST /api/admin/reset
  apiRouter.post("/admin/reset", (req, res) => {
    state.records = [];
    state.selectedPrizeId = findNextPrizeId(dataset.prizes, [], null);
    state.version += 1;
    persistState({ writeAudit: true });
    broadcastStateChange("reset");

    return res.json({
      ok: true,
      state: buildAdminState()
    });
  });

  // 7. GET /api/admin/csv/template/:kind
  apiRouter.get("/admin/csv/template/:kind", (req, res) => {
    const kind = String(req.params.kind || "").trim();
    if (!CSV_KINDS.has(kind)) {
      return res.status(400).json({ ok: false, error: `不支援的 CSV 範本類型：${kind}` });
    }

    const csvText = csvData.getTemplateCsv(kind);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${kind}_template.csv"`);
    return res.send(Buffer.from(csvText, "utf8"));
  });

  // 8. POST /api/admin/csv/validate
  apiRouter.post("/admin/csv/validate", (req, res) => {
    const kind = req.body && typeof req.body.kind === "string" ? req.body.kind.trim() : "";
    const csvText = req.body && typeof req.body.csvText === "string" ? req.body.csvText : "";

    if (!CSV_KINDS.has(kind)) {
      return res.status(400).json({ ok: false, error: `不支援的 CSV 類型：${kind}` });
    }

    const result = validateCsvCandidate(kind, csvText);
    return res.json({
      ok: result.ok,
      kind: result.kind,
      blockedByHistory: result.blockedByHistory,
      parseErrors: result.parseErrors,
      previewHeaders: result.previewHeaders,
      previewRows: result.previewRows,
      totalRowCount: result.totalRowCount,
      health: result.health
    });
  });

  // 9. POST /api/admin/csv/apply
  apiRouter.post("/admin/csv/apply", (req, res) => {
    const kind = req.body && typeof req.body.kind === "string" ? req.body.kind.trim() : "";
    const csvText = req.body && typeof req.body.csvText === "string" ? req.body.csvText : "";

    if (!CSV_KINDS.has(kind)) {
      return res.status(400).json({ ok: false, error: `不支援的 CSV 類型：${kind}` });
    }

    const result = validateCsvCandidate(kind, csvText);
    if (!result.ok) {
      let error = "CSV 驗證失敗，無法套用";
      if (result.blockedByHistory) {
        error = "已有開獎紀錄，不可覆蓋參加者名單或組別配額設定，請先重置所有抽獎紀錄後再上傳";
      } else if (result.parseErrors.length > 0) {
        error = result.parseErrors.join("；");
      } else if (result.health.errors.length > 0) {
        error = result.health.errors.join("；");
      }

      return res.status(400).json({
        ok: false,
        blockedByHistory: result.blockedByHistory,
        parseErrors: result.parseErrors,
        health: result.health,
        error
      });
    }

    const targetFilePath = path.join(resolvedDataDir, `${kind}.csv`);
    const formattedCsv = formatRowsAsBomCsv(kind, result.parsedRows);
    help.writeFileAtomic(targetFilePath, formattedCsv);

    if (kind === "awards") {
      awardsDataset = {
        exists: true,
        rows: result.parsedRows,
        sections: result.parsedSections || [],
        errors: []
      };
      showState = showController.reconcileAwardStateWithSections(showState, awardsDataset.sections);
      showState.showSeq += 1;
      broadcastStateChange("awards-csv-apply");
      return res.json({
        ok: true,
        state: buildAdminState()
      });
    }

    if (kind === "participants") {
      dataset.participants = result.parsedRows;
    } else if (kind === "prizes") {
      dataset.prizes = result.parsedRows;
    } else if (kind === "pool_quotas") {
      dataset.poolQuotas = result.parsedRows;
    }
    dataset.errors = {
      ...(dataset.errors || { participants: [], prizes: [], pool_quotas: [] }),
      [kind]: []
    };
    dataset.allErrors = [
      ...(dataset.errors.participants || []).map(msg => `[participants.csv] ${msg}`),
      ...(dataset.errors.prizes || []).map(msg => `[prizes.csv] ${msg}`),
      ...(dataset.errors.pool_quotas || []).map(msg => `[pool_quotas.csv] ${msg}`)
    ];
    dataset.ok = dataset.allErrors.length === 0;

    const preferredId = state.records.length > 0 ? state.selectedPrizeId : null;
    state.selectedPrizeId = findNextPrizeId(dataset.prizes, state.records, preferredId);
    state.version += 1;
    persistState({ writeAudit: false });
    broadcastStateChange("csv-apply");

    return res.json({
      ok: true,
      state: buildAdminState()
    });
  });

  // 10. GET /api/admin/export/csv
  apiRouter.get("/admin/export/csv", (req, res) => {
    const csvContent = help.buildAuditCsv(state.records);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="lottery_audit_results.csv"');
    return res.send(Buffer.from(csvContent, "utf8"));
  });

  // 11. GET /api/admin/export/xlsx
  apiRouter.get("/admin/export/xlsx", (req, res) => {
    const buffer = help.buildAuditXlsxBuffer(state.records);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", 'attachment; filename="lottery_audit_results.xlsx"');
    return res.send(buffer);
  });

  // 12. Award Presentation Endpoints
  apiRouter.post("/admin/awards/present", (req, res) => {
    const body = req.body || {};
    const playlist = getCurrentPlaylist();
    const shouldPlayLinkedVideo =
      body.playLinkedVideo !== undefined
        ? Boolean(body.playLinkedVideo)
        : showState.avatar.awardPresenterMode === "video";
    const result = showController.presentAwardWithLinkedVideo(
      showState,
      awardsDataset.sections,
      playlist,
      {
        sectionId: body.sectionId,
        skipCover: Boolean(body.skipCover),
        playLinkedVideo: shouldPlayLinkedVideo,
        videoMode: body.videoMode || "corner"
      }
    );
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    showState = result.showState;
    broadcastStateChange("award-present");
    startAwardSpeechForCurrentState();
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/admin/awards/navigate", (req, res) => {
    const body = req.body || {};
    const result = showController.navigateAward(showState, awardsDataset.sections, {
      action: body.action,
      page: body.page
    });
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    showState = result.showState;
    if (result.changed) {
      broadcastStateChange("award-navigate");
      startAwardSpeechForCurrentState();
    }
    return res.json({ ok: true, changed: Boolean(result.changed), state: buildAdminState() });
  });

  apiRouter.post("/stage/awards/navigate", (req, res) => {
    const body = req.body || {};
    const action =
      body.action ||
      (Number(body.direction) > 0 ? "next" : Number(body.direction) < 0 ? "prev" : "advance");
    const result = showController.navigateAward(showState, awardsDataset.sections, {
      action,
      page: body.page
    });
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    showState = result.showState;
    if (result.changed) {
      broadcastStateChange("stage-award-navigate");
      startAwardSpeechForCurrentState();
    }
    return res.json({ ok: true, changed: Boolean(result.changed), state: buildStageState() });
  });

  apiRouter.post("/admin/awards/exit", (req, res) => {
    const stopVideo = Boolean(req.body && req.body.stopVideo);
    cancelActiveSpeech({ interruptAvatar: true, clearHighlight: false });
    const result = showController.exitAward(showState);
    showState = result.showState;
    let changed = Boolean(result.changed);
    if (stopVideo && showState.video.active) {
      const stopped = showController.applyVideoControl(showState, getCurrentPlaylist(), { action: "stop" });
      if (stopped.ok) {
        showState = stopped.showState;
        changed = true;
      }
    }
    if (changed) {
      broadcastStateChange("award-exit");
    }
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/admin/awards/clear-presented", (req, res) => {
    showState = showController.clearPresentedAwards(showState);
    broadcastStateChange("award-clear-presented");
    return res.json({ ok: true, state: buildAdminState() });
  });

  // 13. Seamless Video Deck & Playlist Endpoints
  apiRouter.post("/admin/videos/control", (req, res) => {
    const playlist = getCurrentPlaylist();
    const result = showController.applyVideoControl(showState, playlist, req.body || {});
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    showState = result.showState;
    if (showState.video.active) {
      // Mutual exclusion: playing any backup/fullscreen video immediately mutes & suppresses AI MC
      cancelActiveSpeech({ interruptAvatar: true, clearHighlight: true });
    }
    broadcastStateChange("video-control");
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/admin/videos/upload", (req, res) => {
    const rawFilename = req.headers["x-file-name"] || req.query.filename || "";
    const sanitized = mediaStore.sanitizeVideoFilename(rawFilename);
    if (!sanitized.ok) {
      req.resume();
      return res.status(400).json({ ok: false, error: sanitized.error });
    }

    fs.mkdirSync(resolvedVideosDir, { recursive: true });
    const targetPath = path.join(resolvedVideosDir, sanitized.filename);
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    const writeStream = fs.createWriteStream(tmpPath);

    let receivedBytes = 0;
    let failed = false;

    const failUpload = (statusCode, errorMsg) => {
      if (failed) return;
      failed = true;
      writeStream.destroy();
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (_) {
        // Ignore cleanup failure
      }
      if (!res.headersSent) {
        res.status(statusCode).json({ ok: false, error: errorMsg });
      }
    };

    req.on("data", chunk => {
      if (failed) return;
      receivedBytes += chunk.length;
      if (receivedBytes > mediaStore.MAX_VIDEO_UPLOAD_BYTES) {
        req.pause();
        failUpload(413, "影片檔案超過 2GB 上限");
      }
    });

    req.on("aborted", () => {
      failUpload(499, "影片上傳已中斷");
    });

    req.on("error", err => {
      failUpload(400, `讀取上傳串流失敗：${err.message}`);
    });

    writeStream.on("error", err => {
      failUpload(500, `寫入影片檔案失敗：${err.message}`);
    });

    writeStream.on("finish", () => {
      if (failed) return;
      if (receivedBytes <= 0) {
        failUpload(400, "上傳的影片內容為空");
        return;
      }
      try {
        fs.renameSync(tmpPath, targetPath);
      } catch (err) {
        failUpload(500, `儲存影片檔案失敗：${err.message}`);
        return;
      }

      const currentPlaylist = getCurrentPlaylist();
      mediaConfig = mediaStore.saveMediaConfigAtomic(resolvedCacheDir, {
        items: currentPlaylist.map(item => ({
          filename: item.filename,
          title: item.title,
          defaultMode: item.defaultMode,
          defaultLoop: item.defaultLoop,
          defaultEndBehavior: item.defaultEndBehavior
        }))
      });
      showState.showSeq += 1;
      broadcastStateChange("video-upload");

      if (!res.headersSent) {
        res.json({
          ok: true,
          filename: sanitized.filename,
          sizeBytes: receivedBytes,
          state: buildAdminState()
        });
      }
    });

    req.pipe(writeStream);
  });

  apiRouter.put("/admin/videos/playlist", (req, res) => {
    const incomingItems = req.body && Array.isArray(req.body.items) ? req.body.items : null;
    if (!incomingItems) {
      return res.status(400).json({ ok: false, error: "請提供有效的 items 清單陣列" });
    }
    mediaConfig = mediaStore.saveMediaConfigAtomic(resolvedCacheDir, { items: incomingItems });
    getCurrentPlaylist();
    showState.showSeq += 1;
    broadcastStateChange("video-playlist-update");
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.delete("/admin/videos/:filename", (req, res) => {
    const sanitized = mediaStore.sanitizeVideoFilename(req.params.filename || "");
    if (!sanitized.ok) {
      return res.status(400).json({ ok: false, error: sanitized.error });
    }
    const targetPath = path.join(resolvedVideosDir, sanitized.filename);
    if (!fs.existsSync(targetPath)) {
      return res.status(404).json({ ok: false, error: `找不到影片檔案：${sanitized.filename}` });
    }

    if (showState.video.active && showState.video.filename === sanitized.filename) {
      const stopped = showController.applyVideoControl(showState, getCurrentPlaylist(), { action: "stop" });
      if (stopped.ok) showState = stopped.showState;
    }

    try {
      fs.unlinkSync(targetPath);
    } catch (err) {
      return res.status(500).json({ ok: false, error: `刪除影片失敗：${err.message}` });
    }

    mediaConfig = mediaStore.saveMediaConfigAtomic(resolvedCacheDir, {
      items: (mediaConfig.items || []).filter(item => item.filename !== sanitized.filename)
    });
    getCurrentPlaylist();
    showState.showSeq += 1;
    broadcastStateChange("video-delete");
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/stage/video-telemetry", (req, res) => {
    const result = showController.applyVideoTelemetry(showState, req.body || {});
    showState = result.showState;
    broadcastSse("telemetry", showState.telemetry);
    if (result.stateChanged) {
      broadcastStateChange("video-ended");
    }
    return res.json({ ok: true, stateChanged: result.stateChanged });
  });

  // 14. AI MC Director, TTS Pre-bake & Fallback Audio Endpoints
  apiRouter.get("/admin/avatar/status", async (req, res) => {
    const health = await activeAvatarBridge.checkStatus({ force: Boolean(req.query.force) });
    return res.json({
      ok: true,
      live2dHealth: health,
      cacheCoverage: activeTtsService.inspectCacheCoverage({
        voiceId: showState.avatar.voiceId,
        awardsSections: awardsDataset.sections,
        prizes: dataset.prizes
      })
    });
  });

  apiRouter.post("/admin/avatar/control", async (req, res) => {
    const body = req.body || {};
    const result = showController.applyAvatarControl(showState, body);
    if (!result.ok) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    showState = result.showState;
    if (result.interruptRequired) {
      cancelActiveSpeech({ interruptAvatar: true, clearHighlight: true });
    } else if (String(body.action || "").toLowerCase() === "set-expression") {
      if (!showState.video.active && showState.avatar.enabled) {
        const motionPreset = typeof body.motionPreset === "string" ? body.motionPreset.trim() : "";
        if (motionPreset && avatarBridgeModule.MOTION_PRESETS[motionPreset]) {
          await activeAvatarBridge.perform({
            mode: "interrupt",
            expression: showState.avatar.expression,
            props: buildPropsMap(showState.avatar.props),
            motionPreset
          });
        } else {
          await activeAvatarBridge.setState({
            expression: showState.avatar.expression,
            props: buildPropsMap(showState.avatar.props)
          });
        }
      }
    }
    broadcastStateChange("avatar-control");
    return res.json({ ok: true, state: buildAdminState() });
  });

  apiRouter.post("/admin/avatar/speak", async (req, res) => {
    const body = req.body || {};
    if (showState.video.active) {
      return res.status(400).json({ ok: false, error: "目前正在播放影片，請先暫停或關閉影片後再使用 AI MC 播報" });
    }
    if (showState.avatar.mode === "manual" && showState.avatar.slotOverride === "hidden") {
      return res.status(400).json({
        ok: false,
        error: "目前 AI MC 站位為「暫時隱藏」，請先切回 AUTO 或其他顯示站位再進行播報"
      });
    }
    if (!showState.avatar.enabled) {
      const restored = showController.applyAvatarControl(showState, { action: "restore" });
      if (restored.ok) showState = restored.showState;
    }

    const presetId = typeof body.presetId === "string" ? body.presetId.trim() : "";
    let clipKey = "";
    let text = "";
    let expression = "happy";
    let props = [];
    let motionPreset = "greet_wave";

    if (presetId) {
      const preset = ttsModule.SOUNDBOARD_PRESETS.find(p => p.id === presetId);
      if (!preset) {
        return res.status(400).json({ ok: false, error: `找不到快捷聲卡：${presetId}` });
      }
      clipKey = `soundboard_${preset.id}`;
      text = preset.text;
      expression = preset.expression || "happy";
      if (preset.id === "void_redraw") {
        props = ["prop_void_sweat"];
        motionPreset = "void_shrug";
      } else if (preset.id === "bonus_hype" || preset.id === "countdown") {
        props = ["prop_matsuri_fan"];
        motionPreset = "roof_open_hype";
      }
    } else {
      text = ttsModule.sanitizeNonTieredText(String(body.text || "").trim());
      if (!text) {
        return res.status(400).json({ ok: false, error: "請輸入要由 AI MC 播報的台詞" });
      }
      if (text.length > 220) {
        return res.status(400).json({ ok: false, error: "單次臨時播報台詞請勿超過 220 字" });
      }
      expression = typeof body.expression === "string" ? body.expression : "happy";
      motionPreset = "congrats_bow";
    }

    cancelActiveSpeech({ interruptAvatar: true, clearHighlight: false });
    const cueRes = await dispatchAvatarCue({
      clipKey,
      text,
      expression,
      props,
      motionPreset,
      silent: false,
      synthesizeIfMissing: true
    });
    broadcastStateChange("avatar-speak");
    return res.json({
      ok: true,
      spokenText: text,
      durationMs: cueRes.durationMs,
      live2dOnline: cueRes.live2dOnline,
      state: buildAdminState()
    });
  });

  apiRouter.post("/admin/avatar/prebake", async (req, res) => {
    const body = req.body || {};
    const targetVoices = body.allVoices
      ? Object.keys(ttsModule.VOICE_PROFILES)
      : [showState.avatar.voiceId];
    const summary = await activeTtsService.prebakeDataset({
      voiceIds: targetVoices,
      awardsSections: awardsDataset.sections,
      prizes: dataset.prizes,
      concurrency: 3,
      force: Boolean(body.force),
      timeoutMs: 10000
    });
    return res.json({
      ok: summary.ok,
      summary,
      state: buildAdminState()
    });
  });

  apiRouter.get("/avatar/audio/*", (req, res) => {
    const rawRel = String(req.params[0] || "").trim();
    if (!rawRel || rawRel.includes("..") || !/\.(mp3|wav)$/i.test(rawRel)) {
      return res.status(400).json({ ok: false, error: "無效的音訊路徑" });
    }
    const target = path.resolve(activeTtsService.cacheDir, rawRel);
    const cacheRootWithSep = activeTtsService.cacheDir.endsWith(path.sep)
      ? activeTtsService.cacheDir
      : activeTtsService.cacheDir + path.sep;
    if (!target.startsWith(cacheRootWithSep) || !fs.existsSync(target)) {
      return res.status(404).json({ ok: false, error: "找不到對應的快取音訊檔" });
    }
    return res.sendFile(target);
  });

  // Unknown /api routes -> clean 404 JSON
  apiRouter.use((req, res) => {
    res.status(404).json({ ok: false, error: `找不到 API 路徑：${req.originalUrl}` });
  });

  app.use("/api", apiRouter);

  // Serve prize/static images and streamed videos explicitly from dataDir
  app.use("/server/data/img", express.static(path.join(resolvedDataDir, "img")));
  app.use("/server/data/videos", express.static(resolvedVideosDir));

  // Admin shortcut redirect
  app.get("/admin", (req, res) => {
    res.redirect(302, "/admin.html");
  });

  // Avoid noisy /favicon.ico 404s in Stage/Admin browser consoles
  app.get("/favicon.ico", (req, res) => {
    res.status(204).end();
  });

  // Serve root index.html cleanly
  app.get("/", (req, res, next) => {
    const primaryIndex = path.join(resolvedStaticDir, "index.html");
    if (fs.existsSync(primaryIndex)) {
      return res.sendFile(primaryIndex);
    }
    if (!hasExplicitStaticDir) {
      const fallbackIndex = path.join(fallbackDistDir, "index.html");
      if (fs.existsSync(fallbackIndex)) {
        return res.sendFile(fallbackIndex);
      }
    }
    return next();
  });

  // Static files
  app.use(express.static(resolvedStaticDir));
  if (!hasExplicitStaticDir && fallbackDistDir !== resolvedStaticDir && fs.existsSync(fallbackDistDir)) {
    app.use(express.static(fallbackDistDir));
  }

  // Optional file watcher for external edits on disk
  let watcher = null;
  if (watchFiles) {
    fs.mkdirSync(resolvedVideosDir, { recursive: true });
    const watchTargets = [
      path.join(resolvedDataDir, "participants.csv"),
      path.join(resolvedDataDir, "prizes.csv"),
      path.join(resolvedDataDir, "pool_quotas.csv"),
      path.join(resolvedDataDir, "awards.csv"),
      resolvedVideosDir
    ];

    watcher = chokidar.watch(watchTargets, {
      persistent: true,
      ignoreInitial: true,
      depth: 1,
      awaitWriteFinish: {
        stabilityThreshold: 300,
        pollInterval: 100
      }
    });

    const handleExternalChange = filePath => {
      try {
        const resolvedPath = path.resolve(filePath);
        if (resolvedPath.startsWith(resolvedVideosDir + path.sep)) {
          if (mediaStore.isAllowedVideoFilename(path.basename(resolvedPath))) {
            getCurrentPlaylist();
            showState.showSeq += 1;
            broadcastStateChange("video-fs-change");
            console.log(`已偵測影片資料夾異動 (${path.basename(resolvedPath)})`);
          }
          return;
        }

        const baseName = path.basename(filePath).toLowerCase();
        if (baseName === "awards.csv") {
          const reloadedAwards = csvData.loadAwardsFile(resolvedDataDir);
          if (reloadedAwards.errors.length > 0) {
            console.warn(`忽略無效外部 awards.csv 變更：${reloadedAwards.errors.join("；")}`);
            return;
          }
          awardsDataset = reloadedAwards;
          showState = showController.reconcileAwardStateWithSections(showState, awardsDataset.sections);
          showState.showSeq += 1;
          broadcastStateChange("awards-fs-change");
          console.log(`已熱重載外部 awards.csv（${awardsDataset.sections.length} 個部分）`);
          return;
        }

        if (
          state.records.length > 0 &&
          (baseName === "participants.csv" || baseName === "pool_quotas.csv")
        ) {
          console.warn(`已有開獎紀錄，忽略外部變更 (${filePath})`);
          return;
        }
        const reloaded = csvData.loadDataFiles(resolvedDataDir);
        if (!reloaded.ok) {
          console.warn(`忽略無效外部 CSV 變更 (${filePath}): ${reloaded.allErrors.join("；")}`);
          return;
        }
        const validation = validateDataset({
          participants: reloaded.participants,
          prizes: reloaded.prizes,
          poolQuotas: reloaded.poolQuotas,
          existingRecords: state.records
        });
        if (!validation.ok) {
          console.warn(
            `外部 CSV 健康檢查未通過 (${filePath})，維持既有資料：${validation.errors.join("；")}`
          );
          return;
        }
        if (datasetFingerprint(reloaded) === datasetFingerprint(dataset)) {
          return;
        }
        dataset = reloaded;
        state.selectedPrizeId = findNextPrizeId(
          dataset.prizes,
          state.records,
          state.selectedPrizeId
        );
        state.version += 1;
        persistState({ writeAudit: false });
        broadcastStateChange("csv-fs-change");
        console.log(`已熱重載外部 CSV 變更 (${filePath})，狀態版本更新至 v${state.version}`);
      } catch (err) {
        console.error(`熱重載外部檔案失敗 (${filePath}):`, err);
      }
    };

    watcher.on("change", handleExternalChange);
    watcher.on("add", handleExternalChange);
    watcher.on("unlink", filePath => {
      const resolvedPath = path.resolve(filePath);
      if (resolvedPath.startsWith(resolvedVideosDir + path.sep)) {
        if (mediaStore.isAllowedVideoFilename(path.basename(resolvedPath))) {
          getCurrentPlaylist();
          showState.showSeq += 1;
          broadcastStateChange("video-fs-unlink");
        }
      }
    });
  }

  app.closeWatcher = async () => {
    cancelActiveSpeech({ interruptAvatar: false, clearHighlight: false });
    clearInterval(sseHeartbeat);
    for (const res of sseClients) {
      try {
        res.end();
      } catch (_) {
        // Ignore already-closed client
      }
    }
    sseClients.clear();
    if (watcher) {
      const activeWatcher = watcher;
      watcher = null;
      await activeWatcher.close();
    }
  };

  return app;
}

function run(devPort, noOpen) {
  let port = process.env.PORT || 18888;
  if (devPort !== undefined && devPort !== null && String(devPort).trim() !== "") {
    port = devPort;
  } else if (process.argv.length > 2 && require.main === module) {
    port = process.argv[2];
  }

  let openBrowser = true;
  if (noOpen !== undefined && noOpen !== null) {
    openBrowser = String(noOpen).toLowerCase() !== "n" && noOpen !== false;
  } else if (process.argv.length > 3 && String(process.argv[3]).toLowerCase() === "n") {
    openBrowser = false;
  }
  if (process.env.NO_OPEN === "1" || process.env.NO_OPEN === "true") {
    openBrowser = false;
  }

  const app = createApp({ watchFiles: true });
  const server = app.listen(port, () => {
    const address = server.address();
    const listeningPort = typeof address === "object" && address ? address.port : port;
    const localIP = getLocalIP();
    console.log(`lottery server listening at http://127.0.0.1:${listeningPort} (LAN http://${localIP}:${listeningPort})`);
    if (openBrowser) {
      Promise.resolve(opn(`http://127.0.0.1:${listeningPort}`)).catch(() => {});
    }
  });

  server.on("close", () => {
    app.closeWatcher().catch(() => {});
  });

  return server;
}

if (require.main === module) {
  run(...process.argv.slice(2));
}

module.exports = {
  createApp,
  run
};
