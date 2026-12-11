const { normalizeVideoMode, normalizeEndBehavior } = require("./mediaStore");

const DEFAULT_AWARD_PER_PAGE = 10;
const VALID_CORNERS = new Set(["bottom-right", "bottom-left", "top-right", "top-left"]);
const VALID_CORNER_SIZES = new Set(["sm", "md", "lg"]);

function normalizeCorner(corner, fallback = "bottom-right") {
  const val = String(corner ?? "").trim().toLowerCase();
  return VALID_CORNERS.has(val) ? val : fallback;
}

function normalizeCornerSize(size, fallback = "md") {
  const val = String(size ?? "").trim().toLowerCase();
  return VALID_CORNER_SIZES.has(val) ? val : fallback;
}

function clampVolume(volume, fallback = 1) {
  const num = Number(volume);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, Math.round(num * 100) / 100));
}

function createDefaultShowState() {
  return {
    showSeq: 1,
    stageMode: "lottery",
    award: {
      activeSectionId: null,
      step: "cover",
      page: 0,
      presentedSectionIds: []
    },
    video: {
      active: false,
      filename: null,
      title: "",
      url: "",
      status: "stopped",
      mode: "fullscreen",
      corner: "bottom-right",
      cornerSize: "md",
      loop: false,
      endBehavior: "auto-hide",
      muted: false,
      volume: 1,
      commandSeq: 0,
      commandType: "none",
      seekTargetSec: null,
      updatedAt: null
    },
    telemetry: {
      filename: null,
      status: "stopped",
      currentTime: 0,
      duration: 0,
      autoplayMuted: false,
      stageAudioUnlocked: false,
      reportedAt: null
    }
  };
}

function paginateWinners(winners = [], perPage = DEFAULT_AWARD_PER_PAGE) {
  const list = Array.isArray(winners) ? winners : [];
  const effectivePerPage =
    Number.isInteger(perPage) && perPage > 0 ? perPage : DEFAULT_AWARD_PER_PAGE;
  if (list.length === 0) return [];
  const pages = [];
  for (let i = 0; i < list.length; i += effectivePerPage) {
    pages.push(list.slice(i, i + effectivePerPage));
  }
  return pages;
}

function findAwardSection(sections = [], sectionId) {
  if (!sectionId) return null;
  return (Array.isArray(sections) ? sections : []).find(s => s.sectionId === sectionId) || null;
}

function buildAwardStageView(sections = [], awardState = {}) {
  const section = findAwardSection(sections, awardState?.activeSectionId);
  if (!section) return null;

  const perPage =
    Number.isInteger(section.perPage) && section.perPage > 0
      ? section.perPage
      : DEFAULT_AWARD_PER_PAGE;
  const pages = paginateWinners(section.winners, perPage);
  const totalPages = Math.max(1, pages.length);
  const page = Math.max(0, Math.min(Number.isInteger(awardState?.page) ? awardState.page : 0, totalPages - 1));
  const step = awardState?.step === "winners" ? "winners" : "cover";
  const pageWinners = step === "winners" ? pages[page] || [] : [];

  return {
    sectionId: section.sectionId,
    title: section.title,
    subtitle: section.subtitle || "",
    step,
    page,
    totalPages,
    perPage,
    totalWinners: section.winners.length,
    winners: pageWinners.map(w => ({
      name: String(w.name || "").trim(),
      department: String(w.department || "").trim(),
      note: String(w.note || "").trim()
    })),
    hasPrev: step === "winners",
    hasNext: step === "cover" ? section.winners.length > 0 : page < totalPages - 1,
    videoFile: section.videoFile || ""
  };
}

function presentAwardSection(showState, sections = [], { sectionId, skipCover = false } = {}) {
  const targetId = String(sectionId || "").trim();
  const section = findAwardSection(sections, targetId);
  if (!section) {
    return { ok: false, error: `找不到頒獎部分：${targetId || "(空白)"}` };
  }

  const presented = new Set(showState.award.presentedSectionIds || []);
  presented.add(section.sectionId);

  const nextState = {
    ...showState,
    showSeq: showState.showSeq + 1,
    stageMode: "award",
    award: {
      activeSectionId: section.sectionId,
      step: skipCover ? "winners" : "cover",
      page: 0,
      presentedSectionIds: Array.from(presented)
    }
  };

  return { ok: true, showState: nextState, section };
}

function navigateAward(showState, sections = [], { action, page } = {}) {
  if (showState.stageMode !== "award" || !showState.award.activeSectionId) {
    return { ok: false, error: "目前大螢幕未處於頒獎模式" };
  }

  const section = findAwardSection(sections, showState.award.activeSectionId);
  if (!section) {
    return { ok: false, error: "目前的頒獎部分不存在於名單中" };
  }

  const perPage =
    Number.isInteger(section.perPage) && section.perPage > 0
      ? section.perPage
      : DEFAULT_AWARD_PER_PAGE;
  const pages = paginateWinners(section.winners, perPage);
  const totalPages = Math.max(1, pages.length);
  const currentStep = showState.award.step === "winners" ? "winners" : "cover";
  const currentPage = Math.max(0, Math.min(showState.award.page || 0, totalPages - 1));

  let nextStep = currentStep;
  let nextPage = currentPage;
  const normalizedAction = String(action || "").trim().toLowerCase();

  if (normalizedAction === "reveal") {
    nextStep = "winners";
    nextPage = Number.isInteger(page) ? Math.max(0, Math.min(page, totalPages - 1)) : 0;
  } else if (normalizedAction === "cover") {
    nextStep = "cover";
    nextPage = 0;
  } else if (normalizedAction === "next" || normalizedAction === "advance") {
    if (currentStep === "cover") {
      nextStep = "winners";
      nextPage = 0;
    } else if (currentPage < totalPages - 1) {
      nextPage = currentPage + 1;
    } else {
      return { ok: true, changed: false, showState };
    }
  } else if (normalizedAction === "prev") {
    if (currentStep === "winners" && currentPage > 0) {
      nextPage = currentPage - 1;
    } else if (currentStep === "winners" && currentPage === 0) {
      nextStep = "cover";
      nextPage = 0;
    } else {
      return { ok: true, changed: false, showState };
    }
  } else if (normalizedAction === "goto") {
    const parsedPage = Number(page);
    if (!Number.isInteger(parsedPage) || parsedPage < 0 || parsedPage >= totalPages) {
      return { ok: false, error: `無效的頁碼：${page}（有效範圍 1 至 ${totalPages}）` };
    }
    nextStep = "winners";
    nextPage = parsedPage;
  } else {
    return { ok: false, error: `不支援的頒獎導覽動作：${action}` };
  }

  if (nextStep === currentStep && nextPage === currentPage) {
    return { ok: true, changed: false, showState };
  }

  return {
    ok: true,
    changed: true,
    showState: {
      ...showState,
      showSeq: showState.showSeq + 1,
      award: {
        ...showState.award,
        step: nextStep,
        page: nextPage
      }
    }
  };
}

function exitAward(showState) {
  if (showState.stageMode !== "award") {
    return { ok: true, changed: false, showState };
  }
  return {
    ok: true,
    changed: true,
    showState: {
      ...showState,
      showSeq: showState.showSeq + 1,
      stageMode: "lottery"
    }
  };
}

function clearPresentedAwards(showState) {
  return {
    ...showState,
    showSeq: showState.showSeq + 1,
    award: {
      ...showState.award,
      presentedSectionIds:
        showState.stageMode === "award" && showState.award.activeSectionId
          ? [showState.award.activeSectionId]
          : []
    }
  };
}

function reconcileAwardStateWithSections(showState, sections = []) {
  const validIds = new Set((Array.isArray(sections) ? sections : []).map(s => s.sectionId));
  const filteredPresented = (showState.award.presentedSectionIds || []).filter(id => validIds.has(id));
  const activeId = showState.award.activeSectionId;

  if (showState.stageMode === "award" && (!activeId || !validIds.has(activeId))) {
    return {
      ...showState,
      showSeq: showState.showSeq + 1,
      stageMode: "lottery",
      award: {
        activeSectionId: null,
        step: "cover",
        page: 0,
        presentedSectionIds: filteredPresented
      }
    };
  }

  if (activeId && validIds.has(activeId)) {
    const section = findAwardSection(sections, activeId);
    const totalPages = Math.max(1, paginateWinners(section.winners, section.perPage).length);
    const clampedPage = Math.max(0, Math.min(showState.award.page || 0, totalPages - 1));
    return {
      ...showState,
      award: {
        ...showState.award,
        page: clampedPage,
        presentedSectionIds: filteredPresented
      }
    };
  }

  return {
    ...showState,
    award: {
      ...showState.award,
      activeSectionId: null,
      presentedSectionIds: filteredPresented
    }
  };
}

function buildLoadPlayVideoState(showState, item, overrides = {}) {
  const nowIso = new Date().toISOString();
  const prev = showState.video;
  const mode =
    overrides.mode !== undefined
      ? normalizeVideoMode(overrides.mode, item.defaultMode || "fullscreen")
      : overrides.preserveMode
        ? prev.mode
        : normalizeVideoMode(item.defaultMode, "fullscreen");
  const loop =
    overrides.loop !== undefined ? Boolean(overrides.loop) : Boolean(item.defaultLoop);
  const endBehavior =
    overrides.endBehavior !== undefined
      ? normalizeEndBehavior(overrides.endBehavior, item.defaultEndBehavior || "auto-hide")
      : normalizeEndBehavior(item.defaultEndBehavior, "auto-hide");

  return {
    ...showState,
    showSeq: showState.showSeq + 1,
    video: {
      ...prev,
      active: true,
      filename: item.filename,
      title: item.title,
      url: item.url,
      status: "playing",
      mode,
      corner: overrides.corner !== undefined ? normalizeCorner(overrides.corner, prev.corner) : prev.corner,
      cornerSize:
        overrides.cornerSize !== undefined
          ? normalizeCornerSize(overrides.cornerSize, prev.cornerSize)
          : prev.cornerSize,
      loop,
      endBehavior,
      muted: overrides.muted !== undefined ? Boolean(overrides.muted) : prev.muted,
      volume: overrides.volume !== undefined ? clampVolume(overrides.volume, prev.volume) : prev.volume,
      commandSeq: prev.commandSeq + 1,
      commandType: "load-play",
      seekTargetSec: 0,
      updatedAt: nowIso
    },
    telemetry: {
      ...showState.telemetry,
      filename: item.filename,
      status: "playing",
      currentTime: 0,
      autoplayMuted: false
    }
  };
}

function applyVideoControl(showState, playlist = [], command = {}) {
  const items = Array.isArray(playlist) ? playlist : [];
  const action = String(command?.action || "").trim().toLowerCase();
  const prev = showState.video;
  const nowIso = new Date().toISOString();

  const findByFilename = name => items.find(item => item.filename === name) || null;
  const findIndexByFilename = name => items.findIndex(item => item.filename === name);

  if (action === "config") {
    const nextVideo = {
      ...prev,
      mode: command.mode !== undefined ? normalizeVideoMode(command.mode, prev.mode) : prev.mode,
      corner: command.corner !== undefined ? normalizeCorner(command.corner, prev.corner) : prev.corner,
      cornerSize:
        command.cornerSize !== undefined
          ? normalizeCornerSize(command.cornerSize, prev.cornerSize)
          : prev.cornerSize,
      loop: command.loop !== undefined ? Boolean(command.loop) : prev.loop,
      endBehavior:
        command.endBehavior !== undefined
          ? normalizeEndBehavior(command.endBehavior, prev.endBehavior)
          : prev.endBehavior,
      muted: command.muted !== undefined ? Boolean(command.muted) : prev.muted,
      volume: command.volume !== undefined ? clampVolume(command.volume, prev.volume) : prev.volume,
      commandType: "config",
      updatedAt: nowIso
    };
    return {
      ok: true,
      showState: {
        ...showState,
        showSeq: showState.showSeq + 1,
        video: nextVideo
      }
    };
  }

  if (action === "stop") {
    return {
      ok: true,
      showState: {
        ...showState,
        showSeq: showState.showSeq + 1,
        video: {
          ...prev,
          active: false,
          status: "stopped",
          commandSeq: prev.commandSeq + 1,
          commandType: "stop",
          seekTargetSec: null,
          updatedAt: nowIso
        },
        telemetry: {
          ...showState.telemetry,
          status: "stopped",
          currentTime: 0,
          autoplayMuted: false
        }
      }
    };
  }

  if (action === "pause") {
    if (!prev.active) {
      return { ok: true, showState };
    }
    return {
      ok: true,
      showState: {
        ...showState,
        showSeq: showState.showSeq + 1,
        video: {
          ...prev,
          status: "paused",
          commandSeq: prev.commandSeq + 1,
          commandType: "pause",
          updatedAt: nowIso
        },
        telemetry: {
          ...showState.telemetry,
          status: "paused"
        }
      }
    };
  }

  if (action === "seek") {
    if (!prev.active) {
      return { ok: false, error: "目前沒有播放中的影片可供跳轉進度" };
    }
    const targetSec = Number(command.seekTargetSec);
    if (!Number.isFinite(targetSec) || targetSec < 0) {
      return { ok: false, error: "無效的跳轉時間秒數" };
    }
    return {
      ok: true,
      showState: {
        ...showState,
        showSeq: showState.showSeq + 1,
        video: {
          ...prev,
          status: prev.status === "ended-hold" ? "paused" : prev.status,
          commandSeq: prev.commandSeq + 1,
          commandType: "seek",
          seekTargetSec: Math.round(targetSec * 100) / 100,
          updatedAt: nowIso
        },
        telemetry: {
          ...showState.telemetry,
          currentTime: Math.round(targetSec * 100) / 100
        }
      }
    };
  }

  if (action === "toggle") {
    if (prev.active && prev.status === "playing") {
      return applyVideoControl(showState, items, { action: "pause" });
    }
    return applyVideoControl(showState, items, { ...command, action: "play" });
  }

  if (action === "load-play") {
    const requestedName = String(command.filename || "").trim();
    const target = requestedName
      ? findByFilename(requestedName)
      : findByFilename(prev.filename) || items[0] || null;
    if (!target) {
      return {
        ok: false,
        error: requestedName ? `找不到影片檔案：${requestedName}` : "目前沒有可播放的影片，請先上傳或放入影片檔"
      };
    }
    return {
      ok: true,
      showState: buildLoadPlayVideoState(showState, target, command)
    };
  }

  if (action === "play") {
    const requestedName = String(command.filename || "").trim();
    if (requestedName && requestedName !== prev.filename) {
      return applyVideoControl(showState, items, { ...command, action: "load-play" });
    }
    if (!prev.active || !prev.filename || !findByFilename(prev.filename)) {
      return applyVideoControl(showState, items, { ...command, action: "load-play" });
    }
    if (prev.status === "ended-hold") {
      const currentItem = findByFilename(prev.filename);
      return {
        ok: true,
        showState: buildLoadPlayVideoState(showState, currentItem, {
          ...command,
          preserveMode: command.mode === undefined,
          loop: command.loop !== undefined ? command.loop : prev.loop,
          endBehavior: command.endBehavior !== undefined ? command.endBehavior : prev.endBehavior
        })
      };
    }
    return {
      ok: true,
      showState: {
        ...showState,
        showSeq: showState.showSeq + 1,
        video: {
          ...prev,
          status: "playing",
          mode: command.mode !== undefined ? normalizeVideoMode(command.mode, prev.mode) : prev.mode,
          corner: command.corner !== undefined ? normalizeCorner(command.corner, prev.corner) : prev.corner,
          cornerSize:
            command.cornerSize !== undefined
              ? normalizeCornerSize(command.cornerSize, prev.cornerSize)
              : prev.cornerSize,
          loop: command.loop !== undefined ? Boolean(command.loop) : prev.loop,
          endBehavior:
            command.endBehavior !== undefined
              ? normalizeEndBehavior(command.endBehavior, prev.endBehavior)
              : prev.endBehavior,
          commandSeq: prev.commandSeq + 1,
          commandType: "play",
          updatedAt: nowIso
        },
        telemetry: {
          ...showState.telemetry,
          status: "playing"
        }
      }
    };
  }

  if (action === "next" || action === "prev") {
    if (items.length === 0) {
      return { ok: false, error: "目前播放清單沒有影片" };
    }
    const currentIdx = findIndexByFilename(prev.filename);
    let nextIdx = 0;
    if (currentIdx === -1) {
      nextIdx = action === "next" ? 0 : items.length - 1;
    } else {
      const delta = action === "next" ? 1 : -1;
      nextIdx = (currentIdx + delta + items.length) % items.length;
    }
    const target = items[nextIdx];
    return {
      ok: true,
      showState: buildLoadPlayVideoState(showState, target, command)
    };
  }

  return { ok: false, error: `不支援的影片播控動作：${action || "(空白)"}` };
}

function presentAwardWithLinkedVideo(
  showState,
  sections = [],
  playlist = [],
  { sectionId, skipCover = true, playLinkedVideo = false, videoMode = "corner" } = {}
) {
  const awardResult = presentAwardSection(showState, sections, { sectionId, skipCover });
  if (!awardResult.ok) {
    return awardResult;
  }

  let nextState = awardResult.showState;
  const linkedFilename = awardResult.section.videoFile;
  if (playLinkedVideo && linkedFilename) {
    const videoResult = applyVideoControl(nextState, playlist, {
      action: "load-play",
      filename: linkedFilename,
      mode: normalizeVideoMode(videoMode, "corner")
    });
    if (!videoResult.ok) {
      return {
        ok: false,
        error: `已找到頒獎部分，但關聯影片無法播放：${videoResult.error}`
      };
    }
    nextState = videoResult.showState;
  }

  return { ok: true, showState: nextState, section: awardResult.section };
}

function reconcileVideoStateWithPlaylist(showState, playlist = []) {
  const items = Array.isArray(playlist) ? playlist : [];
  const activeFile = showState.video.filename;
  if (!activeFile) return showState;

  const matched = items.find(item => item.filename === activeFile);
  if (!matched) {
    if (!showState.video.active) {
      return {
        ...showState,
        video: {
          ...showState.video,
          filename: null,
          title: "",
          url: ""
        }
      };
    }
    return {
      ...showState,
      showSeq: showState.showSeq + 1,
      video: {
        ...showState.video,
        active: false,
        filename: null,
        title: "",
        url: "",
        status: "stopped",
        commandSeq: showState.video.commandSeq + 1,
        commandType: "stop",
        seekTargetSec: null,
        updatedAt: new Date().toISOString()
      }
    };
  }

  if (matched.title !== showState.video.title || matched.url !== showState.video.url) {
    return {
      ...showState,
      video: {
        ...showState.video,
        title: matched.title,
        url: matched.url
      }
    };
  }

  return showState;
}

function applyVideoTelemetry(showState, payload = {}) {
  const nowIso = new Date().toISOString();
  const prevTel = showState.telemetry;
  const nextCurrentTime = Number.isFinite(Number(payload.currentTime))
    ? Math.max(0, Number(payload.currentTime))
    : prevTel.currentTime;
  const nextDuration = Number.isFinite(Number(payload.duration))
    ? Math.max(0, Number(payload.duration))
    : prevTel.duration;

  let nextState = {
    ...showState,
    telemetry: {
      filename: typeof payload.filename === "string" ? payload.filename : prevTel.filename,
      status: typeof payload.status === "string" ? payload.status : prevTel.status,
      currentTime: Math.round(nextCurrentTime * 100) / 100,
      duration: Math.round(nextDuration * 100) / 100,
      autoplayMuted:
        payload.autoplayMuted !== undefined ? Boolean(payload.autoplayMuted) : prevTel.autoplayMuted,
      stageAudioUnlocked:
        payload.stageAudioUnlocked !== undefined
          ? Boolean(payload.stageAudioUnlocked)
          : prevTel.stageAudioUnlocked,
      reportedAt: nowIso
    }
  };

  let stateChanged = false;
  const matchesActiveVideo =
    showState.video.active &&
    !showState.video.loop &&
    (!payload.filename || payload.filename === showState.video.filename) &&
    (payload.commandSeq === undefined || Number(payload.commandSeq) === showState.video.commandSeq);

  if (payload.ended === true && matchesActiveVideo) {
    if (showState.video.endBehavior === "auto-hide") {
      nextState = {
        ...nextState,
        showSeq: showState.showSeq + 1,
        video: {
          ...showState.video,
          active: false,
          status: "stopped",
          commandType: "stop",
          seekTargetSec: null,
          updatedAt: nowIso
        },
        telemetry: {
          ...nextState.telemetry,
          status: "stopped",
          currentTime: 0,
          autoplayMuted: false
        }
      };
      stateChanged = true;
    } else if (showState.video.status !== "ended-hold") {
      nextState = {
        ...nextState,
        showSeq: showState.showSeq + 1,
        video: {
          ...showState.video,
          status: "ended-hold",
          updatedAt: nowIso
        },
        telemetry: {
          ...nextState.telemetry,
          status: "ended-hold"
        }
      };
      stateChanged = true;
    }
  }

  return { showState: nextState, stateChanged };
}

function buildStageVideoView(showState, playlist = []) {
  const items = Array.isArray(playlist) ? playlist : [];
  const video = showState.video;
  let preloadUrl = "";
  if (items.length > 1 && video.filename) {
    const idx = items.findIndex(item => item.filename === video.filename);
    if (idx >= 0) {
      preloadUrl = items[(idx + 1) % items.length].url;
    }
  } else if (!video.active && items.length > 0) {
    preloadUrl = items[0].url;
  }

  return {
    active: Boolean(video.active),
    filename: video.filename || "",
    title: video.title || "",
    url: video.url || "",
    status: video.status,
    mode: video.mode,
    corner: video.corner,
    cornerSize: video.cornerSize,
    loop: Boolean(video.loop),
    endBehavior: video.endBehavior,
    muted: Boolean(video.muted),
    volume: video.volume,
    commandSeq: video.commandSeq,
    commandType: video.commandType,
    seekTargetSec: video.seekTargetSec,
    preloadUrl
  };
}

module.exports = {
  DEFAULT_AWARD_PER_PAGE,
  VALID_CORNERS,
  VALID_CORNER_SIZES,
  normalizeCorner,
  normalizeCornerSize,
  clampVolume,
  createDefaultShowState,
  paginateWinners,
  findAwardSection,
  buildAwardStageView,
  presentAwardSection,
  navigateAward,
  exitAward,
  clearPresentedAwards,
  reconcileAwardStateWithSections,
  applyVideoControl,
  presentAwardWithLinkedVideo,
  reconcileVideoStateWithPlaylist,
  applyVideoTelemetry,
  buildStageVideoView
};
