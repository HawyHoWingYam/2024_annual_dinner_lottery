import "./index.css";
import { createProjection } from "./projection";
const { createRoundClient, cancelStageReveal } = require("./roundClient.cjs");
const { stageAvatarHeaders, fetchJson, postJson } = require("./stageClientSeams.cjs");
const { mcShortcut, cueAllowed } = require("./mcKeys.cjs");
import { gsap } from "gsap";
const { revealLayoutForCount, awardLayoutForCount, projectionLayout } = require("./revealLayout.cjs");
const { stageGaze } = require("./stageGaze.cjs");
const { SLOT_COUNT } = require("./logisticsModel.cjs");
const { roofBurstDuration, fullScreenRainDuration } = require("./animationConfig.cjs");
const {
  STAGE_PHASES,
  STAGE_POLL_INTERVAL_MS,
  getLockoutDurationMs,
  isStageBusy,
  isVideoFullscreenActive,
  createStageMachine,
  transitionPhase,
  receiveStageState,
  isOlderStageState,
  canStartDraw,
  canSelectPrize,
  resolveKeyAction,
  shouldSwallowKey,
  resolveOverlayClickAction,
  directionForAction,
  formatNextDrawViewModel,
  formatRevealViewModel,
  getEffectiveAvatarStageState,
  resolveAvatarStageViewModel
} = require("./stageStateMachine.cjs");

const STAGE_POLL_SSE_OPEN_MS = 4500;

const app = document.querySelector("#app");
const state = {
  machine: createStageMachine(),
  currentRack: null,
  rackCount: 0,
  restockTimeline: null,
  exitTimelines: [],
  revealTimeline: null,
  awardTimeline: null,
  videoFadeTimeline: null,
  lockoutTimer: null,
  pollTimer: null,
  telemetryTimer: null,
  eventSource: null,
  tornDown: false,
  toastTimer: null,
  pollingInFlight: false,
  pollQueued: false,
  selectingPrize: false,
  navigatingAward: false,
  mutationSeq: 0,
  lastRenderedPrizeKey: "",
  lastAwardKey: "",
  awardVisible: false,
  latestVideoState: null,
  lastVideoCommandSeq: -1,
  lastVideoSeekSeq: 0,
  endedVideoCommandSeq: -1,
  endedVideoFilename: "",
  lastEndedRetryAt: 0,
  endedReportInFlight: false,
  endedRetryTimer: null,
  currentVideoFilename: "",
  videoVisible: false,
  stageAudioUnlocked: false,
  requiresFreshUnlock: false,
  videoGeneration: 0,
  autoplayMuted: false,
  lastPreloadUrl: "",
  workers: [],
  workersNeedResize: false,
  nextWorkerSpawnIndex: 0,
  restockCycles: 0,
  servingWorker: null,
  rackExchanging: false,
  revealSubStage: "idle",
  revealWinnerCount: 0,
  avatarEmbedMountedUrl: "",
  avatarFrameReady: false,
  avatarLastPauseSent: null,
  avatarGazeTimer: null,
  rainCanvas: null,
  rainContext: null,
  rainScene: null,
  panicSeq: 0
};

app.innerHTML = `
  <div class="app-shell">
    <header class="topbar">
      <div class="brand">
        <div><h1>百農社</h1><p>HYAKUNOUSHA</p></div>
      </div>
      <div class="top-actions">
        <button id="stageTakeoverBtn" style="position:relative;z-index:50" class="stage-takeover-btn" type="button" hidden>點擊接管為主投影</button>
        <span class="status-pill"><i class="status-dot"></i><span id="lineStatus">正在準備店鋪</span></span>
      </div>
    </header>
    <main class="main-layout">
      <section class="stage" aria-label="百農社補貨與抽獎舞台">
        <div class="stage-glow"></div>
        <div class="scene-caption"><strong>HANA OMUSUBI WORKS</strong><span>一顆一顆補滿好運</span></div>
        <div class="shop-scene">
          <img class="shopfront-image" src="img/onigiri-shopfront.webp" alt="">
          <div id="stagePrizeBoard" class="stage-prize-board" aria-live="polite" hidden>
            <span id="stagePrizeBadge" class="stage-prize-badge" hidden>補抽</span>
            <h2 id="stagePrizeTitle" class="stage-prize-title"></h2>
          </div>
          <div id="rackBay" class="rack-bay" aria-label="店鋪展示貨架"></div>
          <div class="roof-hatch" id="roofHatch" aria-hidden="true"><span class="hatch-door hatch-door-left"></span><span class="hatch-door hatch-door-right"></span></div>
          <div id="workerLine" class="worker-line" aria-hidden="true"></div>
        </div>
        <div class="stage-floor-shadow"></div>
      </section>
    </main>
    <footer class="footer"><span>一口飯糰，一份好運。 <b>祝大家滿載而歸。</b></span><span>HANA <b>·</b> GOOD THINGS ARE COOKING</span></footer>
  </div>
  <section id="awardMoment" class="award-moment" aria-hidden="true" aria-live="polite">
    <div class="draw-wash award-wash"></div>
    <div id="awardCover" class="award-cover" hidden>
      <div class="award-cover-badge">HONOR &amp; RECOGNITION · 百農社表揚頒獎</div>
      <div class="award-cover-card">
        <h2 id="awardCoverTitle" class="award-cover-title"></h2>
        <p id="awardCoverSubtitle" class="award-cover-subtitle" hidden></p>
      </div>
      <div id="awardCoverMeta" class="award-cover-meta"></div>
    </div>
    <div id="awardReveal" class="winner-reveal award-reveal" hidden>
      <header class="winner-heading award-heading">
        <div class="reveal-title-box award-title-box">
          <h2 id="awardTitle"></h2>
          <p id="awardSubtitle" class="award-subtitle" hidden></p>
        </div>
      </header>
      <div id="awardGrid" class="winner-grid" aria-label="頒獎得獎名單"></div>
      <div id="awardPagePill" class="award-page-pill" hidden></div>
    </div>
  </section>
  <section id="drawMoment" class="draw-moment" aria-hidden="true" aria-live="assertive">
    <div class="draw-wash"></div>
    <div id="rainField" class="rain-field" aria-hidden="true"></div>
    <div id="winnerReveal" class="winner-reveal">
      <header class="winner-heading">
        <div class="reveal-title-box"><h2 id="revealTitle"></h2></div>
      </header>
      <div id="winnerGrid" class="winner-grid" aria-label="得獎者"></div>
      <p id="revealBottom" class="reveal-bottom" aria-hidden="true">按 Space / Enter / Esc 或點擊返回</p>
    </div>
  </section>
  <button id="stageUnlockBtn" type="button" class="stage-takeover-btn" hidden
    style="position:fixed;top:16px;right:24px;z-index:51">點擊解鎖音訊</button>
  <section id="videoStage" class="video-stage is-hidden" aria-hidden="true">
    <div id="videoBackdrop" class="video-backdrop"></div>
    <div id="videoFrame" class="video-frame" data-corner="bottom-right" data-size="md">
      <video id="stageVideo" class="stage-video" playsinline preload="auto"></video>
    </div>
    <video id="stageVideoPreload" class="stage-video-preload" preload="metadata" muted aria-hidden="true"></video>
  </section>
  <aside id="avatarStageSlot" class="avatar-stage-slot is-hidden" data-slot="hidden" aria-hidden="true">
    <iframe id="avatarIframe" class="avatar-iframe" allow="autoplay; camera" referrerpolicy="origin" title="百農社 AI MC"></iframe>
  </aside>
  <div id="avatarSpeechPill" class="avatar-speech-pill" hidden></div>
  <span id="stageKeyLockBadge" role="status" hidden
    style="position:fixed;bottom:1rem;left:1rem;z-index:1000;pointer-events:none;padding:.35em .8em;border-radius:1em;background:#17212eed;color:#fff3c4;font:600 14px/1.4 system-ui">舞台鍵盤已鎖</span>
  <div id="toast" class="toast is-hidden" role="status"></div>`;

const dom = {
  stagePrizeBoard: document.querySelector("#stagePrizeBoard"),
  stageKeyLockBadge: document.querySelector("#stageKeyLockBadge"),
  stagePrizeBadge: document.querySelector("#stagePrizeBadge"),
  stagePrizeTitle: document.querySelector("#stagePrizeTitle"),
  rackBay: document.querySelector("#rackBay"),
  workerLine: document.querySelector("#workerLine"),
  stageUnlockBtn: document.querySelector("#stageUnlockBtn"),
  stageTakeoverBtn: document.querySelector("#stageTakeoverBtn"),
  hatch: document.querySelector("#roofHatch"),
  awardMoment: document.querySelector("#awardMoment"),
  awardCover: document.querySelector("#awardCover"),
  awardCoverTitle: document.querySelector("#awardCoverTitle"),
  awardCoverSubtitle: document.querySelector("#awardCoverSubtitle"),
  awardCoverMeta: document.querySelector("#awardCoverMeta"),
  awardReveal: document.querySelector("#awardReveal"),
  awardTitle: document.querySelector("#awardTitle"),
  awardSubtitle: document.querySelector("#awardSubtitle"),
  awardGrid: document.querySelector("#awardGrid"),
  awardPagePill: document.querySelector("#awardPagePill"),
  drawMoment: document.querySelector("#drawMoment"),
  drawWash: document.querySelector(".draw-wash:not(.award-wash)"),
  rainField: document.querySelector("#rainField"),
  winnerReveal: document.querySelector("#winnerReveal"),
  revealTitle: document.querySelector("#revealTitle"),
  winnerGrid: document.querySelector("#winnerGrid"),
  revealBottom: document.querySelector("#revealBottom"),
  videoStage: document.querySelector("#videoStage"),
  videoBackdrop: document.querySelector("#videoBackdrop"),
  videoFrame: document.querySelector("#videoFrame"),
  stageVideo: document.querySelector("#stageVideo"),
  stageVideoPreload: document.querySelector("#stageVideoPreload"),
  avatarStageSlot: document.querySelector("#avatarStageSlot"),
  avatarIframe: document.querySelector("#avatarIframe"),
  avatarSpeechPill: document.querySelector("#avatarSpeechPill"),
  lineStatus: document.querySelector("#lineStatus"),
  toast: document.querySelector("#toast")
};

function setButtonHidden(btn, hidden) {
  btn.hidden = Boolean(hidden);
  if (hidden && document.activeElement === btn) btn.blur();
}

function updateTakeoverButton(info) {
  const btn = dom.stageTakeoverBtn;
  if (!btn || !info) return;
  if (info.preview) {
    setButtonHidden(btn, false);
    btn.disabled = true;
    btn.textContent = "點擊接管為主投影";
    btn.title = "預覽模式不可接管主投影";
    return;
  }
  if (info.primary) {
    setButtonHidden(btn, true);
    btn.disabled = false;
    btn.textContent = "點擊接管為主投影";
    btn.removeAttribute("title");
    return;
  }
  if (info.claiming) {
    setButtonHidden(btn, false);
    btn.disabled = true;
    btn.textContent = "等待原主投影釋放…";
    btn.title = "正在嘗試接管為主投影（最長等候 6 秒）";
    return;
  }
  if (!info.mayClaim) {
    setButtonHidden(btn, false);
    btn.disabled = false;
    btn.textContent = "點擊接管為主投影";
    btn.title = "手動嘗試接管為主投影（需待原主投影已關閉或離線）";
    if (info.state === "expired") {
      dom.lineStatus.textContent = "目前仍有主投影在線，未接管";
    }
    return;
  }
  setButtonHidden(btn, true);
}

const projection = createProjection({
  iframe: dom.avatarIframe,
  phase: () => state.machine.phase,
  audioUnlocked: () => state.stageAudioUnlocked,
  onOwner(owns, meta = {}) {
    document.documentElement.dataset.stagePrimary = String(owns);
    if (owns) {
      if (meta.manualTakeover || state.requiresFreshUnlock) {
        // Delayed manual takeover can exceed browser user-gesture activation and the
        // 1.8 s gesture memory; always require a separate post-takeover audio unlock gesture.
        pendingUnlockUntil = 0;
        lockStageAudio();
        setButtonHidden(dom.stageUnlockBtn, false);
        dom.lineStatus.textContent = "已接管為主投影 · 請再點擊畫面解鎖音訊";
      } else if (performance.now() < pendingUnlockUntil) {
        unlockStageAudio();
      }
      // A monitor may have started muted before the first lease was granted.
      // Re-attempt play as primary so the browser can allow or reject audible autoplay.
      if (state.videoVisible && !state.latestVideoState?.muted && !projection.panicked()) {
        if (state.requiresFreshUnlock) {
          setAutoplayMuted(true);
          sendVideoTelemetry();
        } else if (dom.stageVideo.muted) {
          state.videoGeneration++;
          dom.stageVideo.pause();
        }
      }
      void rounds.sync();
    } else {
      pendingUnlockUntil = 0;
      rounds.cancel();
      lockStageAudio();
      setButtonHidden(dom.stageUnlockBtn, true);
    }
    syncAvatarLayer();
  },
  onTakeoverState: updateTakeoverButton,
  onRig(ready) {
    state.avatarFrameReady = ready;
    state.avatarLastPauseSent = null;
    syncAvatarLayer();
  },
  onRefresh: pollStageState,
  onPanic() {
    resetEndedVideo();
    state.panicSeq += 1;
    state.mutationSeq += 1; // Discard any pre-panic video poll still in flight.
    setAutoplayMuted(false);
    state.videoGeneration++;
    dom.stageVideo.muted = true;
    dom.stageVideo.pause();
    syncAvatarLayer();
  },
  isVideoQuiet() {
    const video = dom.stageVideo;
    return video.paused || video.muted || video.volume === 0 || !video.src;
  },
  onDismiss(roundId, attempt) {
    const ticket = rounds.activeTicket;
    if (ticket && ticket.roundId === roundId && ticket.attempt === attempt) dismissReveal();
  }
});
const rounds = createRoundClient({
  stageId: projection.stageId, isPrimary: projection.owns,
  // Preserve round acknowledgements, but discard attached snapshots that crossed a panic.
  async fetchImpl(url, options) {
    const panicSeq = state.panicSeq;
    const response = await fetch(url, options);
    return {
      ok: response.ok, status: response.status,
      async json() {
        const result = await response.json();
        if (result?.state && panicSeq !== state.panicSeq) {
          delete result.state;
          void pollStageState();
        }
        return result;
      }
    };
  },
  canOpen: () => state.machine.phase === STAGE_PHASES.STANDBY,
  onOpen(prize, winners, ticket) {
    state.machine = transitionPhase(state.machine, STAGE_PHASES.DRAWING);
    render();
    state.machine = transitionPhase(state.machine, STAGE_PHASES.ANIMATING);
    dom.lineStatus.textContent = "飯糰雨來了！";
    openReveal(prize, winners, ticket);
  },
  onCancel: clearReveal, onState: applyIncomingStageState,
  onRefresh: pollStageState, onError: message => console.warn("輪次待核對", message)
});

const WORKER_SPRITE_SETS = Object.freeze({
  female: Object.freeze({
    holding: Array.from({ length: 8 }, (_, i) => `female-walk-${String(i + 1).padStart(2, "0")}.webp`),
    put: Array.from({ length: 6 }, (_, i) => `female-put-${String(i + 1).padStart(2, "0")}.webp`),
    waveExit: Array.from({ length: 8 }, (_, i) => `female-wave-${String(i + 1).padStart(2, "0")}.webp`)
  }),
  male: Object.freeze({
    holding: Array.from({ length: 8 }, (_, i) => `male-walk-${String(i + 1).padStart(2, "0")}.webp`),
    put: Array.from({ length: 6 }, (_, i) => `male-put-${String(i + 1).padStart(2, "0")}.webp`),
    waveExit: Array.from({ length: 8 }, (_, i) => `male-wave-${String(i + 1).padStart(2, "0")}.webp`)
  })
});

function getWorkerFrames(worker) {
  const gender = worker?.dataset?.gender === "male" ? "male" : "female";
  return WORKER_SPRITE_SETS[gender];
}
const WALK_FRAME_RATE = 12;
const RAIN_BITMAP_WIDTH = 240;
const RAIN_BITMAP_HEIGHT = 208;
const rainSprite = new Image();
let rainBitmapCanvas = null;
let rainBitmapReady = false;
function rasterizeRainSprite() {
  if (rainBitmapReady || !rainSprite.complete || !rainSprite.naturalWidth) return;
  try {
    const offscreen = document.createElement("canvas");
    offscreen.width = RAIN_BITMAP_WIDTH;
    offscreen.height = RAIN_BITMAP_HEIGHT;
    const ctx = offscreen.getContext("2d");
    if (ctx) {
      ctx.drawImage(rainSprite, 0, 0, RAIN_BITMAP_WIDTH, RAIN_BITMAP_HEIGHT);
      rainBitmapCanvas = offscreen;
      rainBitmapReady = true;
    }
  } catch (_) {
    // Fall back to direct image drawing if offscreen rasterization is unavailable
  }
}
rainSprite.addEventListener("load", rasterizeRainSprite);
rainSprite.src = "img/onigiri-rain.svg";
if (rainSprite.complete && rainSprite.naturalWidth > 0) rasterizeRainSprite();

function isRainSpriteReady() {
  if (rainBitmapReady && rainBitmapCanvas) return true;
  if (rainSprite.complete && rainSprite.naturalWidth > 0) {
    rasterizeRainSprite();
    return true;
  }
  return false;
}
function getRainSpriteSource() {
  return rainBitmapReady && rainBitmapCanvas ? rainBitmapCanvas : rainSprite;
}

const preloadedWorkerSprites = [];
function preloadWorkerSprites() {
  if (preloadedWorkerSprites.length > 0) return;
  for (const genderSet of Object.values(WORKER_SPRITE_SETS)) {
    for (const frames of Object.values(genderSet)) {
      for (const file of frames) {
        const img = new Image();
        img.decoding = "async";
        img.src = `worker/${file}`;
        if (typeof img.decode === "function") {
          img.decode().catch(() => {});
        }
        preloadedWorkerSprites.push(img);
      }
    }
  }
}
const rackSlots = Array.from({ length: SLOT_COUNT }, (_, index) => {
  const row = Math.floor(index / 10);
  const column = index % 10;
  return { left: (99 + column * 77) / 960 * 100, top: [44, 149, 255][row] / 416 * 100 };
});

function isReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches || false;
}

function getJson(url, { timeoutMs = 8000, signal } = {}) {
  return fetchJson(url, { headers: { Accept: "application/json" }, cache: "no-store", signal }, timeoutMs);
}


function showToast(message) {
  dom.toast.textContent = message;
  dom.toast.classList.remove("is-hidden");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => dom.toast.classList.add("is-hidden"), 2800);
}

function render(options = {}) {
  dom.stageKeyLockBadge.hidden = !state.machine.stageState?.drawKeyLocked;
  const view = formatNextDrawViewModel(state.machine.stageState, state.machine.phase);
  if (!view.visible) {
    dom.stagePrizeBoard.hidden = true;
    dom.stagePrizeBoard.classList.remove("is-redraw");
    dom.stagePrizeBadge.hidden = true;
    dom.stagePrizeTitle.textContent = "";
    state.lastRenderedPrizeKey = "";
    return;
  }

  dom.stagePrizeBoard.hidden = false;
  dom.stagePrizeBoard.classList.toggle("is-redraw", view.isRedraw);
  dom.stagePrizeBadge.hidden = !view.isRedraw;
  dom.stagePrizeTitle.textContent = view.itemName;
  dom.stagePrizeTitle.style.setProperty("--board-scale", String(textLengthScale(view.itemName, 6)));

  const nextKey = `${state.machine.stageState?.selectedPrizeId || ""}:${view.itemName}:${view.isRedraw}`;
  if (options.animateSwitch && nextKey !== state.lastRenderedPrizeKey && !isReducedMotion()) {
    gsap.fromTo(dom.stagePrizeTitle, { opacity: .45, y: 4 }, { opacity: 1, y: 0, duration: .22, ease: "power2.out" });
  }
  state.lastRenderedPrizeKey = nextKey;
}

function setWorkerFrame(worker, frameFile) {
  if (worker._lastFrame === frameFile) return;
  worker._lastFrame = frameFile;
  const sprite = worker._sprite || (worker._sprite = worker.querySelector(".worker-sprite"));
  if (!sprite) return;
  worker.classList.toggle("is-putting", frameFile.includes("-put-"));
  sprite.src = `worker/${frameFile}`;
}

function frameUpdater(frameType, worker) {
  return function() {
    const frames = getWorkerFrames(worker)[frameType];
    const frameIndex = Math.floor(this.time() * WALK_FRAME_RATE) % frames.length;
    setWorkerFrame(worker, frames[frameIndex]);
  };
}

function pauseRestockAnimations() {
  state.restockTimeline?.pause();
  state.exitTimelines.forEach(timeline => timeline.pause());
}

function resumeRestockAnimations() {
  state.restockTimeline?.resume();
  state.exitTimelines.forEach(timeline => timeline.resume());
}

function createWorkerExit(worker, exitX, duration) {
  worker.classList.add("is-waving-exit");
  const timeline = gsap.to(worker, {
    x: exitX,
    duration,
    ease: "none",
    onUpdate: frameUpdater("waveExit", worker),
    onComplete: () => {
      worker.remove();
      state.exitTimelines = state.exitTimelines.filter(activeTimeline => activeTimeline !== timeline);
    }
  });
  state.exitTimelines.push(timeline);
  return timeline;
}

function createRack() {
  const rack = document.createElement("div");
  rack.className = "rack-layer";
  rack.setAttribute("aria-hidden", "true");
  const shelf = document.createElement("img");
  shelf.className = "rack-frame"; shelf.src = "img/onigiri-shelf-empty.svg"; shelf.alt = "";
  const goods = document.createElement("div"); goods.className = "rack-goods";
  rack.append(shelf, goods);
  return rack;
}

function placeRiceball() {
  if (!state.currentRack || state.rackCount >= SLOT_COUNT) return;
  const slot = rackSlots[state.rackCount];
  const item = document.createElement("img");
  item.className = "shelf-onigiri"; item.src = "img/onigiri-plain.svg"; item.alt = "";
  item.style.left = `${slot.left}%`; item.style.top = `${slot.top}%`;
  state.currentRack.querySelector(".rack-goods").append(item);
  gsap.fromTo(item, { y: -22, scale: .45, autoAlpha: 0 }, { y: 0, scale: 1, autoAlpha: 1, duration: .42, ease: "back.out(1.9)" });
  state.rackCount += 1;
}

function workerQueueX(index, sceneWidth) { return sceneWidth * (.025 + index * .075); }

function repositionStandbyWorkers() {
  if (!state.workers.length) return;
  const sceneWidth = dom.workerLine.closest(".shop-scene")?.clientWidth;
  if (!sceneWidth) return;
  if (state.restockTimeline && !state.restockTimeline.paused() && state.restockTimeline.isActive()) {
    state.workersNeedResize = true;
    return;
  }
  state.workersNeedResize = false;
  state.workers.forEach((worker, idx) => {
    gsap.set(worker, { x: workerQueueX(idx, sceneWidth) });
  });
}

function createQueuedWorker(index, sceneWidth) {
  const gender = state.nextWorkerSpawnIndex % 2 === 0 ? "female" : "male";
  state.nextWorkerSpawnIndex += 1;
  const worker = document.createElement("div");
  worker.className = "restock-worker is-waiting";
  worker.dataset.gender = gender;
  worker.style.animationDelay = `${-index * .24}s`;
  const frames = WORKER_SPRITE_SETS[gender].holding;
  const initialFrame = frames[index % frames.length];
  const sprite = document.createElement("img");
  sprite.className = "worker-sprite";
  sprite.src = `worker/${initialFrame}`;
  sprite.alt = "";
  worker._sprite = sprite;
  worker._lastFrame = initialFrame;
  worker.append(sprite);
  dom.workerLine.append(worker);
  gsap.set(worker, { x: workerQueueX(index, sceneWidth), autoAlpha: 1, scale: .94, y: 2 });
  return worker;
}

function createWorkerLine() {
  dom.workerLine.replaceChildren();
  state.nextWorkerSpawnIndex = 0;
  const sceneWidth = dom.workerLine.closest(".shop-scene").clientWidth;
  // Build queue from right-most (serving next) to left-most so alternating F/M stays strictly F-M-F-M as new workers spawn!
  const slots = new Array(6);
  for (let idx = 5; idx >= 0; idx -= 1) {
    slots[idx] = createQueuedWorker(idx, sceneWidth);
  }
  state.workers = slots;
}

function exchangeRack(onComplete) {
  if (!state.currentRack) return null;
  state.rackExchanging = true;
  const oldRack = state.currentRack;
  const freshRack = createRack();
  dom.rackBay.append(freshRack);
  gsap.set(oldRack, { yPercent: 0, autoAlpha: 1 });
  gsap.set(freshRack, { yPercent: 112, autoAlpha: 1 });
  dom.workerLine.classList.add("is-paused");
  pauseRestockAnimations();
  dom.lineStatus.textContent = "滿架退出中，店員稍候";

  const timeline = gsap.timeline({ onComplete: () => {
    state.rackExchanging = false;
    oldRack.remove();
    freshRack.classList.add("is-current-rack");
    state.currentRack = freshRack;
    state.rackCount = 0;
    state.restockTimeline = null;
    dom.workerLine.classList.remove("is-paused");
    dom.lineStatus.textContent = "空架到位，店員接續補貨";
    if (!isRestockPausedByOverlay()) {
      resumeRestockAnimations();
      if (onComplete) onComplete();
    }
  }});
  timeline.to(oldRack, { yPercent: 118, autoAlpha: 0, duration: .86, ease: "power2.in" }, 0)
    .call(() => oldRack.remove(), [], .9)
    .set(freshRack, { yPercent: 112, autoAlpha: 1 }, .92)
    .to(freshRack, { yPercent: 0, duration: 1.12, ease: "back.out(1.2)" }, .92)
    .to(dom.rackBay, { x: 3, repeat: 5, yoyo: true, duration: .055, ease: "none" }, 2.02)
    .to(dom.rackBay, { x: 0, duration: .1, ease: "power1.out" }, 2.68);
  state.restockTimeline = timeline;
  return timeline;
}

function isRestockPausedByOverlay() {
  return isStageBusy(state.machine.phase) || state.awardVisible;
}

function runRestockCycle() {
  if (isRestockPausedByOverlay() || !state.currentRack || state.workers.length < 2) return;
  const worker = state.workers[state.workers.length - 1];
  const waiting = state.workers.slice(0, -1);
  const sceneWidth = dom.workerLine.closest(".shop-scene")?.clientWidth || 0;
  if (!(sceneWidth > 0)) {
    state.workersNeedResize = true;
    state.restockTimeline = gsap.delayedCall(0.5, runRestockCycle);
    return;
  }
  const workerWidth = worker.getBoundingClientRect().width || sceneWidth * .1;
  const shelfX = sceneWidth * .46;
  const exitX = sceneWidth + workerWidth;
  const approachDuration = .86;
  const placeAt = .88;
  const putFrameList = getWorkerFrames(worker).put;
  const putFrameInterval = 1 / WALK_FRAME_RATE;
  const putCompleteAt = placeAt + (putFrameList.length - 1) * putFrameInterval;
  const exitStartAt = putCompleteAt + putFrameInterval + .08;
  const nextCycleDelay = .12;
  const cycleInterval = exitStartAt + nextCycleDelay;
  const queueSpacing = workerQueueX(1, sceneWidth) - workerQueueX(0, sceneWidth);
  const exitDuration = queueSpacing > 0 && Number.isFinite(exitX - shelfX)
    ? Math.max(0.2, ((exitX - shelfX) / queueSpacing) * cycleInterval)
    : cycleInterval * 8;
  worker.classList.remove("is-waiting"); worker.classList.add("is-serving");
  state.servingWorker = worker;
  setWorkerFrame(worker, getWorkerFrames(worker).holding[0]);
  dom.lineStatus.textContent = "店員排隊補貨中";

  const nextWorker = createQueuedWorker(0, sceneWidth);
  const nextWorkerWidth = nextWorker.getBoundingClientRect().width || sceneWidth * .1;
  gsap.set(nextWorker, { x: -nextWorkerWidth * 1.1, autoAlpha: 0, scale: .94, y: 2 });
  const nextHoldingFrames = getWorkerFrames(nextWorker).holding;
  setWorkerFrame(nextWorker, nextHoldingFrames[state.restockCycles % nextHoldingFrames.length]);
  const timeline = gsap.timeline({ onComplete: () => {
    state.servingWorker = null;
    state.workers = [nextWorker, ...waiting];
    state.restockCycles += 1;
    state.restockTimeline = null;
    if (state.workersNeedResize) repositionStandbyWorkers();
    if (isRestockPausedByOverlay()) return;
    if (state.rackCount >= SLOT_COUNT) {
      exchangeRack(() => {
        if (!isRestockPausedByOverlay()) {
          state.restockTimeline = gsap.delayedCall(nextCycleDelay, runRestockCycle);
        }
      });
    } else {
      state.restockTimeline = gsap.delayedCall(nextCycleDelay, runRestockCycle);
    }
  }});
  timeline.to(worker, { x: shelfX, duration: approachDuration, ease: "power2.out", onUpdate: frameUpdater("holding", worker) }, 0);
  putFrameList.forEach((frame, index) => {
    const frameAt = placeAt + index * putFrameInterval;
    timeline.call(() => setWorkerFrame(worker, frame), [], frameAt);
    if (index === 4) timeline.call(placeRiceball, [], frameAt);
  });
  timeline.call(() => setWorkerFrame(worker, getWorkerFrames(worker).waveExit[0]), [], exitStartAt - .01)
    .call(() => createWorkerExit(worker, exitX, exitDuration), [], exitStartAt);
  waiting.forEach((waitingWorker, index) => {
    timeline.to(waitingWorker, { x: workerQueueX(index + 1, sceneWidth), duration: exitStartAt, ease: "none", onUpdate: frameUpdater("holding", waitingWorker) }, 0);
  });
  timeline.to(nextWorker, { x: workerQueueX(0, sceneWidth), autoAlpha: 1, duration: exitStartAt, ease: "none", onUpdate: frameUpdater("holding", nextWorker) }, 0);
  state.restockTimeline = timeline;
}

function createRainfall(reducedMotion, burstDuration, rainDuration) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const hatchBounds = dom.hatch.getBoundingClientRect();
  const originX = hatchBounds.left + hatchBounds.width / 2;
  const originY = hatchBounds.top + hatchBounds.height / 2;
  const burstColumns = reducedMotion ? 12 : Math.min(32, Math.max(1, Math.ceil(width / 52)));
  const burstRows = reducedMotion ? 1 : 8;
  const burstCount = reducedMotion ? 12 : burstColumns * burstRows;
  const lastBurstDelay = burstDuration * .38;
  const firstWaveEnd = Math.min(.14, lastBurstDelay * .12);
  const burst = [];

  for (let index = 0; index < burstCount; index += 1) {
    const size = 68 + Math.random() * (reducedMotion ? 24 : 44);
    const row = Math.floor(index / burstColumns);
    const column = index % burstColumns;
    const progress = reducedMotion ? .55 : (row + .5) / burstRows;
    const rowOffset = row % 2 ? .5 : 0;
    const across = ((column + .5 + rowOffset + (Math.random() - .5) * .2) / burstColumns) * 2 - 1;
    const targetCenterX = Math.min(width - size / 2, Math.max(size / 2, originX + across * width * .5));
    const targetCenterY = reducedMotion
      ? -Math.max(size * .8, height * .12)
      : -height * (.12 + .88 * progress);
    const delay = Math.random() < .62
      ? Math.random() * firstWaveEnd
      : firstWaveEnd + Math.random() * Math.max(0, lastBurstDelay - firstWaveEnd);
    burst.push({
      x: originX - size / 2,
      y: originY - size / 2,
      size,
      targetX: targetCenterX - size / 2,
      targetY: targetCenterY - size / 2,
      delay,
      duration: Math.max(.22, burstDuration - delay),
      scale: .92 + Math.random() * .24,
      rotation: (-18 + Math.random() * 36) * Math.PI / 180,
      turn: (-85 + Math.random() * 170) * Math.PI / 180
    });
  }

  const columns = Math.max(1, Math.ceil(width / 62));
  const rowsPerScreen = Math.max(1, Math.ceil(height / 64));
  const particleBudget = Math.min(900, Math.max(650, Math.round(width * height / 1750)));
  const maxRainRows = Math.max(1, Math.floor(particleBudget / columns));
  const rainRows = Math.min(reducedMotion ? 4 : rowsPerScreen * 2, maxRainRows);
  const rainCount = columns * rainRows;
  const cellWidth = width / columns;
  const cellHeight = height * 2 / rainRows;
  const fallers = [];

  for (let index = 0; index < rainCount; index += 1) {
    const size = 68 + Math.random() * 42;
    const row = Math.floor(index / columns);
    const column = index % columns;
    const stagger = row % 2 ? .5 : 0;
    const centerX = ((column + stagger + .5) % columns) * cellWidth
      + (Math.random() - .5) * cellWidth * .14;
    const centerY = -height + (row + .5) * cellHeight
      + (Math.random() - .5) * cellHeight * .12;
    const delay = Math.random() * Math.min(reducedMotion ? .08 : .18, rainDuration * .1);
    fallers.push({
      x: Math.min(width - size * .45, Math.max(-size * .55, centerX - size / 2)),
      y: centerY - size / 2,
      endY: centerY - size / 2 + height * (.92 + Math.random() * .16),
      size,
      delay,
      duration: Math.max(.2, rainDuration - delay),
      rotation: (-18 + Math.random() * 36) * Math.PI / 180,
      turn: (-70 + Math.random() * 140) * Math.PI / 180,
      drift: -width * .025 + Math.random() * width * .05,
      scale: .82 + Math.random() * .36
    });
  }

  const { canvas, context, pixelRatio } = ensureRainCanvas(width, height);

  return { canvas, context, pixelRatio, width, height, originX, originY, burst, fallers, burstDuration, rainDuration };
}

function ensureRainCanvas(width, height) {
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
  const targetWidth = Math.max(1, Math.round(width * pixelRatio));
  const targetHeight = Math.max(1, Math.round(height * pixelRatio));
  let canvas = state.rainCanvas;
  let context = state.rainContext;
  if (!canvas) {
    canvas = document.createElement("canvas");
    canvas.className = "rain-canvas";
    context = canvas.getContext("2d", { alpha: true, desynchronized: true });
    state.rainCanvas = canvas;
    state.rainContext = context;
  }
  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    canvas.width = targetWidth;
    canvas.height = targetHeight;
  }
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  if (canvas.parentElement !== dom.rainField) {
    dom.rainField.replaceChildren(canvas);
  }
  if (context) {
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.globalAlpha = 1;
    context.clearRect(0, 0, width, height);
  }
  return { canvas, context, pixelRatio };
}

function clearRainCanvas() {
  const canvas = state.rainCanvas;
  const context = state.rainContext;
  if (!canvas || !context) return;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.globalAlpha = 1;
  context.clearRect(0, 0, canvas.width, canvas.height);
}

function drawRainSprite(context, source, x, y, size, scale, rotation, alpha, width, height, pixelRatio) {
  if (alpha <= 0) return;
  const spriteHeight = size * 104 / 120;
  const reach = size * scale * .8;
  if (x + size / 2 + reach < 0 || x + size / 2 - reach > width
    || y + spriteHeight / 2 + reach < 0 || y + spriteHeight / 2 - reach > height) return;
  const cosine = Math.cos(rotation) * scale * pixelRatio;
  const sine = Math.sin(rotation) * scale * pixelRatio;
  context.setTransform(cosine, sine, -sine, cosine, (x + size / 2) * pixelRatio, (y + spriteHeight / 2) * pixelRatio);
  context.globalAlpha = alpha;
  context.drawImage(source, -size / 2, -spriteHeight / 2, size, spriteHeight);
}

function renderRainfall(scene, timelineTime, sprayStart, rainStart) {
  const { context, pixelRatio, width, height, burst, fallers } = scene;
  if (!context || !isRainSpriteReady() || scene.finished) return;
  const source = getRainSpriteSource();
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.globalAlpha = 1;
  context.clearRect(0, 0, width, height);
  if (timelineTime >= rainStart + scene.rainDuration) {
    scene.finished = true;
    return;
  }

  const burstElapsed = timelineTime - sprayStart;
  if (burstElapsed >= 0 && burstElapsed < scene.burstDuration) {
    for (let index = 0; index < burst.length; index += 1) {
      const particle = burst[index];
      const progress = (burstElapsed - particle.delay) / particle.duration;
      if (progress < 0 || progress >= 1) continue;
      const eased = progress * progress;
      const x = particle.x + (particle.targetX - particle.x) * eased;
      const y = particle.y + (particle.targetY - particle.y) * eased;
      const scale = .2 + (particle.scale - .2) * Math.min(1, progress * 1.8);
      const rotation = particle.rotation + (particle.turn - particle.rotation) * eased;
      const alpha = .96 * Math.min(1, progress * 8);
      drawRainSprite(context, source, x, y, particle.size, scale, rotation, alpha, width, height, pixelRatio);
    }
  }

  const rainElapsed = timelineTime - rainStart;
  if (rainElapsed >= 0) {
    for (let index = 0; index < fallers.length; index += 1) {
      const particle = fallers[index];
      const progress = (rainElapsed - particle.delay) / particle.duration;
      if (progress < 0 || progress >= 1) continue;
      const eased = progress * progress;
      const x = particle.x + particle.drift * eased;
      const y = particle.y + (particle.endY - particle.y) * eased;
      const rotation = particle.rotation + (particle.turn - particle.rotation) * eased;
      drawRainSprite(context, source, x, y, particle.size, particle.scale, rotation, .96, width, height, pixelRatio);
    }
  }
}

function effectiveTextLength(text) {
  let total = 0;
  for (const char of String(text || "").trim()) {
    total += char.charCodeAt(0) <= 0x7f ? 0.55 : 1;
  }
  return total;
}

function textLengthScale(text, normalMax = 4) {
  const len = effectiveTextLength(text);
  if (len <= normalMax) return 1;
  if (len <= normalMax + 2) return 0.84;
  if (len <= normalMax + 5) return 0.70;
  return 0.58;
}

// Fit only on a new page or a geometry change. The actual font, CJK line
// breaks and mixed scripts determine the height. Batch writes before reads
// so that ten cards cost the same number of layout passes as a single card.
function fitWinnerLabels(grid, ball) {
  const labels = Array.from(grid.querySelectorAll(".winner-name,.winner-dept,.winner-prize-box"));
  labels.forEach(label => label.style.removeProperty("font-size"));
  const fits = ({ label, height }) =>
    parseFloat(getComputedStyle(label).height) <= height + .05 && label.scrollWidth <= label.clientWidth + 1;
  const pending = labels.map(label => {
    const parent = label.parentElement;
    const style = getComputedStyle(parent);
    const height = label.classList.contains("winner-prize-box")
      ? ball * .17 + 9 // Note allowance in projectionLayout.
      : parseFloat(parent.childElementCount === 1 ? style.height : style.gridTemplateRows);
    return { label, height, low: 0, high: parseFloat(getComputedStyle(label).fontSize) };
  }).filter(row => row.height > 0 && !fits(row));
  if (!pending.length) return;
  for (let pass = 0; pass < 8; pass++) {
    for (const row of pending) {
      row.size = (row.low + row.high) / 2;
      row.label.style.fontSize = row.size + "px";
    }
    for (const row of pending) {
      if (fits(row)) row.low = row.size;
      else row.high = row.size;
    }
  }
  for (const row of pending) {
    // An unmeasurable element must never keep the last failed bisection
    // attempt (as small as 1/256 of the original name).
    if (row.low > 0) row.label.style.fontSize = row.low + "px";
    else row.label.style.removeProperty("font-size");
  }
}

function renderOnigiriCards(gridEl, winners, { layoutResolver = revealLayoutForCount, boxField = "subItem" } = {}) {
  layoutKey = null;
  invalidateGazeCache({ actor: false, card: true });
  const count = winners.length;
  const layout = layoutResolver(count);
  if (layout) gridEl.dataset.layout = layout;
  else delete gridEl.dataset.layout;
  const hasBox = winners.some(w => Boolean(String(w?.[boxField] || "").trim()));
  gridEl.dataset.hasSubItems = hasBox ? "true" : "false";

  gridEl.replaceChildren(...winners.map(winner => {
    const card = document.createElement("article");
    card.className = "winner-card";

    const ball = document.createElement("div");
    ball.className = "winner-ball";

    const image = document.createElement("img");
    image.src = "img/onigiri-winner.svg";
    image.alt = "";

    const text = document.createElement("div");
    text.className = "winner-text";

    const nameText = String(winner?.name || "").trim() || "幸運得主";
    const name = document.createElement("span");
    name.className = "winner-name";
    name.textContent = nameText;
    text.append(name);

    const deptText = String(winner?.department || "").trim();
    if (deptText) {
      const dept = document.createElement("span");
      dept.className = "winner-dept";
      dept.textContent = deptText;
      text.append(dept);
    }

    ball.append(image, text);
    card.append(ball);

    const boxText = String(winner?.[boxField] || "").trim();
    if (boxText) {
      const prizeBox = document.createElement("div");
      prizeBox.className = "winner-prize-box";
      prizeBox.textContent = boxText;
      card.append(prizeBox);
    }

    return card;
  }));
}

function buildWinnerCards(winners) {
  renderOnigiriCards(dom.winnerGrid, winners, {
    layoutResolver: revealLayoutForCount,
    boxField: "subItem"
  });
}

function buildAwardKey(award) {
  if (!award) return "";
  const names = (award.winners || []).map(w => `${w.name}|${w.department}|${w.note}`).join(",");
  return `${award.sectionId}:${award.step}:${award.page}:${award.title}:${award.subtitle}:${names}`;
}

function triggerStageSfx(name, { replay = false, panicSeq = state.panicSeq } = {}) {
  if (replay || panicSeq !== state.panicSeq || projection.panicked() || !projection.owns()) return;
  const stageState = getEffectiveAvatarStageState(state.machine);
  if (!stageState || stageState.avatar?.enabled === false || stageState.avatar?.suppressedByVideo ||
      stageState.video?.active || state.latestVideoState?.active || ["video", "human"].includes(stageState.director?.mode)) return;
  void projection.playSfx(name, { replay });
}

function syncAwardLayer(stageState) {
  const shouldShow =
    state.machine.phase === STAGE_PHASES.STANDBY &&
    stageState?.stageMode === "award" &&
    Boolean(stageState?.award);

  if (!shouldShow) {
    if (!state.awardVisible) return;
    state.awardVisible = false;
    state.lastAwardKey = "";
    state.awardTimeline?.kill();
    const reduced = isReducedMotion();
    state.awardTimeline = gsap.to(dom.awardMoment, {
      autoAlpha: 0,
      duration: reduced ? .16 : .38,
      ease: "power1.in",
      onComplete: () => {
        state.awardTimeline = null;
        dom.awardMoment.classList.remove("is-active");
        dom.awardMoment.setAttribute("aria-hidden", "true");
        dom.awardCover.hidden = true;
        dom.awardReveal.hidden = true;
        dom.awardGrid.replaceChildren();
        if (!isRestockPausedByOverlay()) {
          dom.lineStatus.textContent = "店員繼續補貨中";
          render();
          resumeRestockAnimations();
          if (!state.restockTimeline) state.restockTimeline = gsap.delayedCall(.2, runRestockCycle);
        }
      }
    });
    return;
  }

  const award = stageState.award;
  const nextKey = buildAwardKey(award);
  const wasVisible = state.awardVisible;
  if (wasVisible && nextKey === state.lastAwardKey) return;

  state.awardVisible = true;
  state.lastAwardKey = nextKey;
  pauseRestockAnimations();
  state.awardTimeline?.kill();

  const reduced = isReducedMotion();
  // Cut the old prize on entry. Animate only the incoming award content
  // so a name cannot appear over a different prize, even on the first frame.
  dom.awardMoment.classList.add("is-active");
  gsap.set(dom.awardMoment, { autoAlpha: 1 });
  dom.awardMoment.setAttribute("aria-hidden", "false");
  dom.lineStatus.textContent = `頒獎中：${award.title}`;

  if (award.step === "cover") {
    dom.awardReveal.hidden = true;
    dom.awardCover.hidden = false;
    dom.awardCoverTitle.textContent = award.title;
    dom.awardCoverTitle.style.setProperty("--award-title-scale", String(textLengthScale(award.title, 10)));
    if (award.subtitle) {
      dom.awardCoverSubtitle.hidden = false;
      dom.awardCoverSubtitle.textContent = award.subtitle;
    } else {
      dom.awardCoverSubtitle.hidden = true;
      dom.awardCoverSubtitle.textContent = "";
    }
    dom.awardCoverMeta.textContent = `得獎人數 ${award.totalWinners} 位`;

    gsap.set(dom.awardCover, { autoAlpha: 0, y: 18, scale: .96 });
    triggerStageSfx("award_chime");
    const tl = gsap.timeline({ onComplete: () => { state.awardTimeline = null; } });
    tl.to(dom.awardCover, { autoAlpha: 1, y: 0, scale: 1, duration: reduced ? .16 : .48, ease: "power2.out" }, wasVisible ? 0 : .08);
    state.awardTimeline = tl;
    return;
  }

  dom.awardCover.hidden = true;
  dom.awardReveal.hidden = false;
  dom.awardTitle.textContent = award.title;
  if (award.subtitle) {
    dom.awardSubtitle.hidden = false;
    dom.awardSubtitle.textContent = award.subtitle;
  } else {
    dom.awardSubtitle.hidden = true;
    dom.awardSubtitle.textContent = "";
  }
  if (award.totalPages > 1) {
    dom.awardPagePill.hidden = false;
    dom.awardPagePill.textContent = `第 ${award.page + 1} / ${award.totalPages} 頁`;
  } else {
    dom.awardPagePill.hidden = true;
    dom.awardPagePill.textContent = "";
  }

  renderOnigiriCards(dom.awardGrid, award.winners || [], {
    layoutResolver: awardLayoutForCount,
    boxField: "note"
  });

  const cards = dom.awardGrid.children;
  gsap.set(dom.awardReveal, { autoAlpha: 1 });
  gsap.set(cards, { y: 24, scale: .9, autoAlpha: 0 });

  const tl = gsap.timeline({ onComplete: () => { state.awardTimeline = null; } });
  tl.to(
    cards,
    {
      y: 0,
      scale: 1,
      autoAlpha: 1,
      duration: reduced ? .16 : .46,
      stagger: reduced ? .01 : .055,
      ease: "power2.out"
    },
    wasVisible ? .02 : .12
  );
  state.awardTimeline = tl;
}

async function sendVideoTelemetry(extra = {}) {
  if (!projection.owns()) return false;
  const videoEl = dom.stageVideo;
  const activeVideo = state.latestVideoState;
  const payload = {
    stageId: projection.stageId,
    filename: state.currentVideoFilename || activeVideo?.filename || "",
    status: !state.videoVisible
      ? "stopped"
      : videoEl.ended
        ? (activeVideo?.endBehavior === "hold-frame" ? "ended-hold" : "stopped")
        : videoEl.paused
          ? "paused"
          : "playing",
    currentTime: Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0,
    duration: Number.isFinite(videoEl.duration) ? videoEl.duration : 0,
    autoplayMuted: state.autoplayMuted,
    stageAudioUnlocked: state.stageAudioUnlocked,
    commandSeq: activeVideo?.commandSeq,
    ...extra
  };
  // Play events and the periodic heartbeat must not overwrite the fallback banner.
  if (payload.status === "playing" && payload.autoplayMuted) {
    payload.status = "autoplay-muted";
    payload.stageAudioUnlocked = false;
  }
  try {
    await fetchJson("/api/stage/video-telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true
    }, 6000);
    return true;
  } catch (_) {
    return false;
  }
}

function resetEndedVideo() {
  clearTimeout(state.endedRetryTimer);
  state.endedRetryTimer = null;
  state.endedVideoCommandSeq = -1;
  state.endedVideoFilename = "";
  state.lastEndedRetryAt = 0;
  state.endedReportInFlight = false;
}

async function reportVideoEnded(attempt = 0) {
  const seq = state.endedVideoCommandSeq;
  if (seq < 0 || projection.panicked() || state.endedReportInFlight || state.endedRetryTimer != null) return;
  if (attempt === 0 && Date.now() - state.lastEndedRetryAt < 1200) return;
  state.endedReportInFlight = true;
  try {
    const status = state.latestVideoState?.endBehavior === "auto-hide" ? "stopped" : "ended-hold";
    const ok = await sendVideoTelemetry({ status, ended: true, commandSeq: seq, filename: state.endedVideoFilename });
    if (seq !== state.endedVideoCommandSeq || projection.panicked()) return;
    state.lastEndedRetryAt = Date.now();
    if (!ok && attempt < 4 && state.latestVideoState?.status === "playing") {
      state.endedRetryTimer = setTimeout(() => {
        state.endedRetryTimer = null;
        void reportVideoEnded(attempt + 1);
      }, 1200 * (attempt + 1));
    }
  } finally {
    if (seq === state.endedVideoCommandSeq) state.endedReportInFlight = false;
  }
}

function applyVideoLayout(videoState, animateMorph) {
  const frame = dom.videoFrame;
  const stage = dom.videoStage;
  const backdrop = dom.videoBackdrop;
  const nextMode = videoState.mode === "corner" ? "corner" : "fullscreen";
  const nextCorner = videoState.corner || "bottom-right";
  const nextSize = videoState.cornerSize || "md";

  const prevMode = stage.classList.contains("is-corner")
    ? "corner"
    : stage.classList.contains("is-fullscreen")
      ? "fullscreen"
      : null;
  const prevCorner = frame.dataset.corner;
  const prevSize = frame.dataset.size;
  const layoutChanged = prevMode !== nextMode || prevCorner !== nextCorner || prevSize !== nextSize;
  const canFlip = animateMorph && layoutChanged && state.videoVisible && !isReducedMotion();

  const beforeRect = canFlip ? frame.getBoundingClientRect() : null;

  stage.classList.toggle("is-fullscreen", nextMode === "fullscreen");
  stage.classList.toggle("is-corner", nextMode === "corner");
  frame.dataset.corner = nextCorner;
  frame.dataset.size = nextSize;

  gsap.to(backdrop, {
    autoAlpha: nextMode === "fullscreen" ? 1 : 0,
    duration: isReducedMotion() ? .12 : .35,
    ease: "power2.out"
  });

  if (canFlip && beforeRect && beforeRect.width > 0 && beforeRect.height > 0) {
    gsap.killTweensOf(frame);
    gsap.set(frame, { clearProps: "transform,transformOrigin" });
    const afterRect = frame.getBoundingClientRect();
    if (afterRect.width > 0 && afterRect.height > 0) {
      gsap.fromTo(
        frame,
        {
          x: beforeRect.left - afterRect.left,
          y: beforeRect.top - afterRect.top,
          scaleX: beforeRect.width / afterRect.width,
          scaleY: beforeRect.height / afterRect.height,
          transformOrigin: "top left"
        },
        {
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          duration: .42,
          ease: "power3.inOut",
          clearProps: "transform,transformOrigin"
        }
      );
    }
  }
}

function videoAudioAllowed() {
  return projection.owns() && !state.requiresFreshUnlock && !projection.panicked();
}

function setAutoplayMuted(muted) {
  state.autoplayMuted = muted;
  setButtonHidden(dom.stageUnlockBtn, !projection.owns() || !(state.requiresFreshUnlock || muted));
}

function syncVideoMute(desiredMuted) {
  const allowed = videoAudioAllowed();
  setAutoplayMuted(projection.owns() && !desiredMuted && (!allowed || state.autoplayMuted));
  dom.stageVideo.muted = Boolean(desiredMuted) || !allowed || state.autoplayMuted;
}

async function attemptVideoPlay(videoEl, desiredMuted, desiredVolume) {
  if (projection.panicked()) return;
  const generation = ++state.videoGeneration;
  videoEl.volume = Number.isFinite(desiredVolume) ? Math.max(0, Math.min(1, desiredVolume)) : 1;
  syncVideoMute(desiredMuted);
  try {
    await videoEl.play();
    if (generation !== state.videoGeneration) return;
    sendVideoTelemetry({ status: "playing" });
  } catch (err) {
    if (generation !== state.videoGeneration) return;
    if (err && err.name === "NotAllowedError" && !videoEl.muted) {
      videoEl.muted = true;
      setAutoplayMuted(true);
      try {
        await videoEl.play();
        if (generation !== state.videoGeneration) return;
        sendVideoTelemetry({ status: "playing" });
      } catch (mutedErr) {
        console.warn("Video playback failed even after mute fallback", mutedErr);
      }
    } else if (err && err.name !== "AbortError") {
      console.warn("Video playback failed", err);
    }
  }
}

function hideVideoOverlay({ clearSource = false } = {}) {
  if (clearSource) resetEndedVideo();
  const videoEl = dom.stageVideo;
  state.videoGeneration++;
  videoEl.pause();
  setAutoplayMuted(false);
  if (!state.videoVisible) {
    if (clearSource) {
      videoEl.removeAttribute("src");
      videoEl.load();
      state.currentVideoFilename = "";
    }
    return;
  }
  state.videoVisible = false;
  state.videoFadeTimeline?.kill();
  const reduced = isReducedMotion();
  state.videoFadeTimeline = gsap.to(dom.videoStage, {
    autoAlpha: 0,
    duration: reduced ? .12 : .35,
    ease: "power1.in",
    onComplete: () => {
      state.videoFadeTimeline = null;
      dom.videoStage.classList.add("is-hidden");
      dom.videoStage.setAttribute("aria-hidden", "true");
      if (clearSource) {
        videoEl.removeAttribute("src");
        videoEl.load();
        state.currentVideoFilename = "";
      }
      sendVideoTelemetry({ status: "stopped", currentTime: 0 });
    }
  });
}

function syncVideoLayer(videoState) {
  if (!videoState || typeof videoState !== "object") return;
  state.latestVideoState = videoState;
  if (projection.panicked()) {
    dom.stageVideo.muted = true;
    if (!dom.stageVideo.paused) dom.stageVideo.pause();
    return;
  }

  if (videoState.preloadUrl && videoState.preloadUrl !== state.lastPreloadUrl) {
    state.lastPreloadUrl = videoState.preloadUrl;
    if (dom.stageVideoPreload.getAttribute("src") !== videoState.preloadUrl) {
      dom.stageVideoPreload.src = videoState.preloadUrl;
    }
  }

  const videoEl = dom.stageVideo;
  const isNewCommand = videoState.commandSeq !== state.lastVideoCommandSeq;
  state.lastVideoCommandSeq = videoState.commandSeq;

  const hasSeekSeq = Number.isInteger(videoState.seekSeq);
  const isNewSeek = (hasSeekSeq ? videoState.seekSeq > state.lastVideoSeekSeq
    : isNewCommand && videoState.commandType === "seek") && Number.isFinite(videoState.seekTargetSec);
  if (hasSeekSeq && (videoState.seekSeq > state.lastVideoSeekSeq || !videoState.active || !videoState.url)) {
    state.lastVideoSeekSeq = videoState.seekSeq;
  }

  if (!videoState.active || !videoState.url || videoState.loop || isNewSeek ||
      videoState.commandSeq !== state.endedVideoCommandSeq ||
      (videoState.filename && videoState.filename !== state.endedVideoFilename)) {
    resetEndedVideo();
  }
  if (!videoState.active || !videoState.url) {
    hideVideoOverlay({ clearSource: false });
    return;
  }

  const ended = state.endedVideoCommandSeq !== -1;
  if (ended) {
    if (videoState.status === "playing") void reportVideoEnded();
    if (videoState.endBehavior === "auto-hide") {
      if (state.videoVisible) hideVideoOverlay();
      return;
    }
  }

  const wasVisible = state.videoVisible;
  state.videoFadeTimeline?.kill();
  dom.videoStage.classList.remove("is-hidden");
  dom.videoStage.setAttribute("aria-hidden", "false");
  state.videoVisible = true;

  applyVideoLayout(videoState, wasVisible);

  if (!wasVisible) {
    gsap.fromTo(
      dom.videoStage,
      { autoAlpha: 0 },
      { autoAlpha: 1, duration: isReducedMotion() ? .12 : .34, ease: "power2.out" }
    );
  } else {
    gsap.set(dom.videoStage, { autoAlpha: 1 });
  }

  videoEl.loop = Boolean(videoState.loop);
  const effectiveVolume = Number.isFinite(videoState.volume) ? Math.max(0, Math.min(1, videoState.volume)) : 1;
  videoEl.volume = effectiveVolume;
  syncVideoMute(videoState.muted);

  if (ended) return;
  const sourceChanged =
    state.currentVideoFilename !== videoState.filename ||
    !videoEl.getAttribute("src");

  if (sourceChanged || (isNewCommand && videoState.commandType === "load-play")) {
    if (hasSeekSeq) state.lastVideoSeekSeq = videoState.seekSeq;
    state.currentVideoFilename = videoState.filename;
    if (videoEl.getAttribute("src") !== videoState.url) {
      videoEl.src = videoState.url;
      videoEl.load();
    } else {
      try {
        videoEl.currentTime = 0;
      } catch (_) {
        // Ignore seek before metadata ready
      }
    }
    if (videoState.status === "playing") {
      attemptVideoPlay(videoEl, videoState.muted, effectiveVolume);
    }
    return;
  }

  if (isNewSeek) {
    try {
      videoEl.currentTime = Math.max(0, videoState.seekTargetSec);
    } catch (_) {
      // Ignore seek errors before ready
    }
    sendVideoTelemetry();
  }

  if (videoState.status === "paused") {
    if (!videoEl.paused) {
      state.videoGeneration++;
      videoEl.pause();
      sendVideoTelemetry({ status: "paused" });
    }
  } else if (videoState.status === "playing") {
    if (videoEl.paused) {
      attemptVideoPlay(videoEl, videoState.muted, effectiveVolume);
    }
  }
}

function postMessageToAvatar(payload) {
  projection.post(payload);
}

function syncAwardSpeakingHighlight() {
  const stageState = getEffectiveAvatarStageState(state.machine);
  const activeIdx =
    state.awardVisible && stageState?.stageMode === "award" && stageState?.award?.step === "winners"
      ? (Number.isInteger(stageState?.avatar?.activeAwardHighlightIndex)
          ? stageState.avatar.activeAwardHighlightIndex
          : -1)
      : -1;
  const cards = dom.awardGrid ? Array.from(dom.awardGrid.children) : [];
  cards.forEach((card, idx) => {
    card.classList.toggle("is-speaking-highlight", idx === activeIdx);
  });
}

const gazeRectCache = {
  actorRect: null,
  cardNode: null,
  cardRect: null,
  avatarTransitioning: false
};
function invalidateGazeCache({ actor = true, card = true } = {}) {
  if (actor) gazeRectCache.actorRect = null;
  if (card) {
    gazeRectCache.cardNode = null;
    gazeRectCache.cardRect = null;
  }
}
function snapshotRect(el) {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}
function getCachedActorRect() {
  if (gazeRectCache.avatarTransitioning) {
    gazeRectCache.actorRect = null;
    return snapshotRect(dom.avatarStageSlot);
  }
  if (!gazeRectCache.actorRect) {
    gazeRectCache.actorRect = snapshotRect(dom.avatarStageSlot);
  }
  return gazeRectCache.actorRect;
}
function getCachedCardRect(cardEl) {
  if (!cardEl) return null;
  if (state.awardTimeline) {
    gazeRectCache.cardNode = null;
    gazeRectCache.cardRect = null;
    return snapshotRect(cardEl);
  }
  if (gazeRectCache.cardNode !== cardEl || !gazeRectCache.cardRect) {
    gazeRectCache.cardNode = cardEl;
    gazeRectCache.cardRect = snapshotRect(cardEl);
  }
  return gazeRectCache.cardRect;
}

let layoutKey;
function syncProjectionLayout() {
  const activeGrid = state.awardVisible ? dom.awardGrid : dom.winnerGrid;
  const count = state.awardVisible && dom.awardReveal.hidden ? 0 : activeGrid.childElementCount;
  const notes = activeGrid.dataset.hasSubItems === "true";
  const slot = dom.avatarStageSlot.dataset.slot;
  const video = state.latestVideoState;
  const key = [activeGrid.id, innerWidth, innerHeight, count, notes, slot, video?.active, video?.corner, video?.mode, video?.cornerSize].join("|");
  if (layoutKey === key) return;
  layoutKey = key;
  invalidateGazeCache();
  const l = projectionLayout({ width: innerWidth, height: innerHeight, count, notes, slot, video });
  Array.from(activeGrid.children).forEach((card, i) => {
    card.style.left = l.offset && i >= count - (count % l.columns) ? l.offset + "px" : "";
  });
  const root = document.documentElement;
  root.dataset.presentationSide = l.left ? "left" : l.right ? "right" : "none";
  root.dataset.presentationMedia = video?.active && video.mode === "corner" ? "corner" : "portrait";
  Object.entries(l).forEach(([key, value]) => {
    root.style.setProperty("--projection-" + key, ["scale", "columns"].includes(key) ? String(value) : value + "px");
  });
  if (count) fitWinnerLabels(activeGrid, l.ball);
}
window.addEventListener("resize", () => {
  invalidateGazeCache();
  syncProjectionLayout();
  repositionStandbyWorkers();
});

function syncAvatarLayer() {
  const rawStageState = getEffectiveAvatarStageState(state.machine);
  const effectiveStageState = projection.panicked() && rawStageState
    ? { ...rawStageState, avatar: { ...(rawStageState.avatar || {}), enabled: false } }
    : rawStageState;
  const vm = resolveAvatarStageViewModel({
    stageState: effectiveStageState,
    phase: state.machine.phase,
    revealSubStage: state.revealSubStage,
    revealWinnerCount: state.revealWinnerCount
  });

  const url = projection.owns() && vm.shouldMountIframe ? vm.embedUrl : "";
  if (state.avatarEmbedMountedUrl !== url) {
    state.avatarEmbedMountedUrl = url;
    state.avatarFrameReady = false;
    state.avatarLastPauseSent = null;
    projection.embed(url);
  }

  const effectiveVisible = vm.visible && state.avatarFrameReady;

  const prevSlot = dom.avatarStageSlot.dataset.slot;
  const nextSlot = effectiveVisible ? vm.slot : "hidden";
  if (prevSlot !== nextSlot) invalidateGazeCache({ actor: true, card: false });
  dom.avatarStageSlot.dataset.slot = nextSlot;
  dom.avatarStageSlot.classList.toggle("is-hidden", !effectiveVisible);
  dom.avatarStageSlot.setAttribute("aria-hidden", effectiveVisible ? "false" : "true");

  syncProjectionLayout();

  if (effectiveVisible && vm.speakingText) {
    dom.avatarSpeechPill.hidden = false;
    if (dom.avatarSpeechPill.textContent !== vm.speakingText) dom.avatarSpeechPill.textContent = vm.speakingText;
  } else {
    dom.avatarSpeechPill.hidden = true;
    dom.avatarSpeechPill.textContent = "";
  }

  const effectivePause = !effectiveVisible || vm.pauseRender;
  if (state.avatarFrameReady && state.avatarLastPauseSent !== effectivePause) {
    state.avatarLastPauseSent = effectivePause;
    postMessageToAvatar({ type: "AVATAR_RENDER_PAUSE", paused: effectivePause });
  }

  syncAwardSpeakingHighlight();
}

function computeAndSendProceduralGaze() {
  if (document.hidden || !state.avatarFrameReady || state.avatarLastPauseSent || dom.avatarStageSlot.classList.contains("is-hidden")) return;
  const activeIdx = state.awardVisible && !dom.awardReveal.hidden
    ? getEffectiveAvatarStageState(state.machine)?.avatar?.activeAwardHighlightIndex : -1;
  const cardEl = Number.isInteger(activeIdx) && activeIdx >= 0 ? dom.awardGrid.children[activeIdx] : null;
  const showingResults = state.awardVisible || state.revealSubStage === "cards";
  const roof = state.revealSubStage === "roof";
  const slot = dom.avatarStageSlot.dataset.slot;
  const needsActorRect = Boolean(
    slot !== "roof-hype" && !roof && (cardEl || (!showingResults && !state.rackExchanging && state.servingWorker))
  );
  const gaze = stageGaze({
    slot, timeMs: performance.now(),
    actor: needsActorRect ? getCachedActorRect() : dom.avatarStageSlot,
    viewport: window,
    card: cardEl ? getCachedCardRect(cardEl) : null,
    showingResults,
    roof,
    exchanging: state.rackExchanging,
    worker: state.servingWorker
  });
  postMessageToAvatar({ type: "AVATAR_GAZE", ...gaze });
}

// A user can tap the projector while its first ownership response is in
// flight. Remember that gesture very briefly, never the command to play.
let pendingUnlockUntil = 0;

function lockStageAudio() {
  state.requiresFreshUnlock = true;
  state.stageAudioUnlocked = false;
  state.videoGeneration++;
  dom.stageVideo.muted = true;
}

function handleAudioUnlockGesture(event) {
  if (event.type === "keydown") {
    if (state.requiresFreshUnlock || event.repeat || event.isComposing || event.keyCode === 229) return;
    if (["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock", "ScrollLock"].includes(event.key) ||
        /^(?:Shift|Control|Alt|Meta)/.test(event.code)) return;
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || mcShortcut(event)) return;
  }
  if (!event.isTrusted || event.target?.closest?.("#stageTakeoverBtn")) return;
  if (event.target === dom.stageUnlockBtn && event.type !== "click") return;
  if (!projection.owns()) {
    if (!state.requiresFreshUnlock) {
      pendingUnlockUntil = performance.now() + 1800;
    }
    return;
  }
  unlockStageAudio();
}

function unlockStageAudio() {
  pendingUnlockUntil = 0;
  const alreadyUnlocked = state.stageAudioUnlocked;
  state.stageAudioUnlocked = true;
  state.requiresFreshUnlock = false;
  const wasAutoplayMuted = state.autoplayMuted;
  setAutoplayMuted(projection.panicked() ? state.autoplayMuted : false);
  projection.unlock();
  if (alreadyUnlocked && !wasAutoplayMuted) return;
  if (dom.lineStatus.textContent.includes("解鎖音訊")) {
    dom.lineStatus.textContent = "主投影音訊已解鎖";
  }
  const activeVideo = state.latestVideoState;
  if (state.videoVisible && videoAudioAllowed() && activeVideo && !activeVideo.muted) {
    dom.stageVideo.muted = false;
    dom.stageVideo.volume = Number.isFinite(activeVideo.volume) ? activeVideo.volume : 1;
  }
  sendVideoTelemetry({ stageAudioUnlocked: true, autoplayMuted: state.autoplayMuted });
}

function applyIncomingStageState(latest, { animateSwitch = false } = {}) {
  if (!latest || typeof latest !== "object") return;

  if (isOlderStageState(state.machine.pendingStageState ?? state.machine.stageState, latest)) return;
  if (projection.sync(latest) === false) return;
  syncVideoLayer(latest.video);
  void rounds.sync(latest);

  const update = receiveStageState(state.machine, latest);
  state.machine = update.machine;
  if (update.deferred) dom.stageKeyLockBadge.hidden = !latest.drawKeyLocked;

  if (update.applied) {
    render({ animateSwitch });
    syncAwardLayer(state.machine.stageState);
  } else if (state.machine.phase === STAGE_PHASES.HOLDING && latest.stageMode === "award") {
    // Operator switched to Award while lottery winners were holding -> dismiss smoothly into Award
    dismissReveal();
  }
  syncAvatarLayer();
}

function openReveal(prize, winners, ticket) {
  clearTimeout(state.lockoutTimer);
  state.lockoutTimer = null;
  state.revealTimeline?.kill();
  gsap.killTweensOf(dom.revealBottom);
  pauseRestockAnimations();
  dom.hatch.classList.add("is-open");
  const isReplay = Boolean(ticket?.attempt > 1);
  const revealPanicSeq = state.panicSeq;
  triggerStageSfx("roof_open", { replay: isReplay, panicSeq: revealPanicSeq });
  state.revealWinnerCount = Array.isArray(winners) ? winners.length : 0;
  state.revealSubStage = "roof";
  syncAvatarLayer();

  const heading = formatRevealViewModel(prize);
  dom.revealTitle.textContent = heading.title;
  buildWinnerCards(winners);

  dom.drawMoment.classList.add("is-active");
  dom.drawMoment.classList.remove("is-holding");
  dom.drawMoment.setAttribute("aria-hidden", "false");
  syncProjectionLayout();
  gsap.set(dom.drawWash, { autoAlpha: 0 });
  gsap.set(dom.rainField, { autoAlpha: 0 });
  gsap.set(dom.winnerReveal, { autoAlpha: 0 });
  gsap.set(dom.revealBottom, { autoAlpha: 0, y: 6 });
  gsap.set(dom.winnerGrid.children, { y: 56, scale: .62, autoAlpha: 0 });
  const winnerNames = dom.winnerGrid.querySelectorAll(".winner-name");
  const winnerDepts = dom.winnerGrid.querySelectorAll(".winner-dept");
  const winnerPrizeBoxes = dom.winnerGrid.querySelectorAll(".winner-prize-box");
  gsap.set(winnerNames, { y: 12, autoAlpha: 0, scale: .84 });
  if (winnerDepts.length > 0) gsap.set(winnerDepts, { y: 10, autoAlpha: 0, scale: .88 });
  if (winnerPrizeBoxes.length > 0) gsap.set(winnerPrizeBoxes, { y: 14, autoAlpha: 0, scale: .9 });

  const reducedMotion = isReducedMotion();
  const burstDuration = reducedMotion ? .35 : Math.max(.1, roofBurstDuration);
  const rainDuration = reducedMotion ? .7 : Math.max(.1, fullScreenRainDuration);
  const rainScene = createRainfall(reducedMotion, burstDuration, rainDuration);
  state.rainScene = rainScene;
  const sprayStart = reducedMotion ? .1 : .2;
  const rainStart = sprayStart + burstDuration;
  const rainEnd = rainStart + rainDuration;
  const cardsStart = rainEnd + (reducedMotion ? .12 : .5);
  const settleDuration = reducedMotion ? .24 : .72;
  const settleStagger = reducedMotion ? .015 : .1;
  const settleEnd = cardsStart + settleDuration + Math.max(0, winners.length - 1) * settleStagger;
  const namesDuration = reducedMotion ? .18 : .4;
  const namesStagger = reducedMotion ? .015 : .08;
  const namesStart = settleEnd + (reducedMotion ? .04 : .16);
  const deptOffset = reducedMotion ? .02 : .06;
  const subItemOffset = reducedMotion ? .04 : .12;
  const tailOffset = winnerPrizeBoxes.length > 0 ? subItemOffset : (winnerDepts.length > 0 ? deptOffset : 0);
  const namesEnd = namesStart + tailOffset + namesDuration + Math.max(0, winners.length - 1) * namesStagger;

  let timeline;
  timeline = gsap.timeline({
    onUpdate: () => renderRainfall(rainScene, timeline.time(), sprayStart, rainStart),
    onComplete: () => {
      state.rainScene = null;
      clearRainCanvas();
      state.revealTimeline = null;
      state.machine = transitionPhase(state.machine, STAGE_PHASES.LOCKOUT);
      clearTimeout(state.lockoutTimer);
      state.lockoutTimer = setTimeout(() => {
        state.lockoutTimer = null;
        if (state.machine.phase !== STAGE_PHASES.LOCKOUT) return;
        state.machine = transitionPhase(state.machine, STAGE_PHASES.HOLDING);
        dom.drawMoment.classList.add("is-holding");
        dom.lineStatus.textContent = "恭喜得獎者！等待返回舞台";
        gsap.to(dom.revealBottom, {
          autoAlpha: .48,
          y: 0,
          duration: reducedMotion ? .12 : .35,
          ease: "power1.out"
        });
      }, getLockoutDurationMs(reducedMotion));
    }
  });

  timeline.to(dom.drawWash, { autoAlpha: reducedMotion ? .96 : .28, duration: reducedMotion ? .12 : .3, ease: "power1.out" }, 0)
    .to(dom.rainField, { autoAlpha: 1, duration: reducedMotion ? .08 : .22, ease: "power1.out" }, sprayStart)
    .call(() => {
      state.revealSubStage = "rain";
      syncAvatarLayer();
      triggerStageSfx("rain_swoosh", { replay: isReplay, panicSeq: revealPanicSeq });
    }, [], rainStart)
    .to(dom.drawWash, { autoAlpha: 1, duration: reducedMotion ? .12 : .48, ease: "power1.out" }, rainStart)
    .to(dom.rainField, { autoAlpha: 0, duration: reducedMotion ? .12 : .46, ease: "power2.out" }, rainEnd)
    .call(() => {
      state.revealSubStage = "cards";
      syncAvatarLayer();
      triggerStageSfx("winner_reveal", { replay: isReplay, panicSeq: revealPanicSeq });
    }, [], cardsStart)
    .to(dom.winnerReveal, { autoAlpha: 1, duration: reducedMotion ? .12 : .28, ease: "power1.out" }, cardsStart)
    .to(dom.winnerGrid.children, { y: 0, scale: 1, autoAlpha: 1, duration: settleDuration, stagger: settleStagger, ease: reducedMotion ? "power1.out" : "back.out(1.65)" }, cardsStart)
    .to(winnerNames, { y: 0, scale: 1, autoAlpha: 1, duration: namesDuration, stagger: namesStagger, ease: reducedMotion ? "power1.out" : "back.out(1.7)" }, namesStart);
  if (winnerDepts.length > 0) {
    timeline.to(winnerDepts, { y: 0, scale: 1, autoAlpha: 1, duration: namesDuration, stagger: namesStagger, ease: reducedMotion ? "power1.out" : "back.out(1.6)" }, namesStart + deptOffset);
  }
  if (winnerPrizeBoxes.length > 0) {
    timeline.to(winnerPrizeBoxes, { y: 0, scale: 1, autoAlpha: 1, duration: namesDuration, stagger: namesStagger, ease: reducedMotion ? "power1.out" : "back.out(1.5)" }, namesStart + subItemOffset);
  }
  timeline.call(() => { void ticket.visible(); }, [], namesEnd);
  if (!reducedMotion) {
    timeline.to(dom.winnerGrid.children, { scale: 1.035, duration: .3, stagger: .035, yoyo: true, repeat: 1, ease: "sine.inOut" }, namesEnd + .08);
  }
  state.revealTimeline = timeline;
}

function clearReveal() {
  clearTimeout(state.lockoutTimer);
  state.revealTimeline?.kill();
  gsap.killTweensOf(dom.revealBottom);
  state.rainScene = null;
  state.revealTimeline = null;
  dom.drawMoment.classList.remove("is-active", "is-holding");
  dom.drawMoment.setAttribute("aria-hidden", "true");
  clearRainCanvas();
  dom.winnerGrid.replaceChildren();
  delete dom.winnerGrid.dataset.layout;
  delete dom.winnerGrid.dataset.hasSubItems;
  dom.hatch.classList.remove("is-open");
  state.revealSubStage = "idle";
  state.revealWinnerCount = 0;
  state.machine = cancelStageReveal(state.machine);
  render();
  syncAwardLayer(state.machine.stageState);
  syncAvatarLayer();
  if (!state.awardVisible) {
    dom.lineStatus.textContent = "店員繼續補貨中";
    resumeRestockAnimations();
    if (!state.restockTimeline) state.restockTimeline = gsap.delayedCall(.2, runRestockCycle);
  }
}

function dismissReveal() {
  if (!projection.owns() || state.machine.phase !== STAGE_PHASES.HOLDING) return;
  const ticket = rounds.activeTicket;
  clearTimeout(state.lockoutTimer);
  state.lockoutTimer = null;
  state.revealTimeline?.kill();
  gsap.killTweensOf(dom.revealBottom);
  state.machine = transitionPhase(state.machine, STAGE_PHASES.FADING);
  dom.drawMoment.classList.remove("is-holding");

  const reducedMotion = isReducedMotion();
  const fadeTimeline = gsap.timeline({
    onComplete: () => {
      clearReveal();
      if (ticket) void ticket.completed();
    }
  });
  fadeTimeline.to([dom.winnerReveal, dom.drawWash], {
    autoAlpha: 0,
    duration: reducedMotion ? .2 : .45,
    ease: "power1.in"
  }, 0);
  state.revealTimeline = fadeTimeline;
}

async function runDraw() {
  if (!canStartDraw(state.machine.phase, state.machine.stageState)) {
    if (state.machine.phase === STAGE_PHASES.STANDBY && state.machine.stageState?.allCompleted) {
      showToast("所有獎項已抽出");
    }
    return;
  }
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  if (!projection.owns() || rounds.busy) return;
  await rounds.draw(state.machine.stageState);
}

async function selectPrize(direction) {
  if (!projection.owns() || !direction || state.selectingPrize || !canSelectPrize(state.machine.phase, state.machine.stageState)) return;
  state.selectingPrize = true;
  state.mutationSeq += 1;
  try {
    const view = state.machine.stageState;
    const result = await postJson("/api/stage/select-prize", {
      direction, stageId: projection.stageId, expectedVersion: view.version,
      expectedServerEpoch: view.serverEpoch, expectedNextRoundId: view.nextRoundId
    });
    if (!result?.ok) throw new Error(result?.error || "無法切換獎項");
    state.mutationSeq += 1;
    if (result.state) {
      const update = receiveStageState(state.machine, result.state);
      state.machine = update.machine;
      if (update.applied) render({ animateSwitch: true });
    }
  } catch (error) {
    // Keep operational warnings off the public stage screen; console + Admin reflect latest state.
    console.warn("Stage prize selection rejected:", error.code || error.message);
    void pollStageState();
  } finally {
    state.selectingPrize = false;
  }
}

async function navigateStageAward(action) {
  if (!projection.owns() || state.navigatingAward || state.machine.stageState?.stageMode !== "award") return;
  state.navigatingAward = true;
  const panicSeq = state.panicSeq;
  state.mutationSeq += 1;
  try {
    const result = await postJson("/api/stage/awards/navigate", { action, stageId: projection.stageId, expectedAwardRevision: state.machine.stageState.awardRevision, expectedShowSeq: state.machine.stageState.showSeq });
    if (panicSeq !== state.panicSeq) return void pollStageState();
    state.mutationSeq += 1;
    if (result?.state) {
      applyIncomingStageState(result.state);
    }
  } catch (error) {
    console.warn("Stage award navigation rejected:", error.code || error.message);
    void pollStageState();
  } finally {
    state.navigatingAward = false;
  }
}

async function pollStageState() {
  if (state.pollingInFlight) {
    state.pollQueued = true;
    return;
  }
  state.pollingInFlight = true;
  state.pollQueued = false;
  const seqAtStart = state.mutationSeq;
  try {
    const latest = await getJson("/api/state?view=stage");
    if (seqAtStart !== state.mutationSeq) return;
    applyIncomingStageState(latest);
  } catch (error) {
    console.warn("Stage state poll failed", error);
  } finally {
    state.pollingInFlight = false;
    if (state.pollQueued) {
      state.pollQueued = false;
      pollStageState();
    }
  }
}

function teardownStageResources() {
  state.tornDown = true;
  state.eventSource?.close();
  state.eventSource = null;
  clearInterval(state.avatarGazeTimer);
  state.avatarGazeTimer = null;
  clearInterval(state.telemetryTimer);
  state.telemetryTimer = null;
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  clearTimeout(state.endedRetryTimer);
  state.endedRetryTimer = null;
  clearTimeout(state.lockoutTimer);
  state.lockoutTimer = null;
  clearTimeout(state.toastTimer);
  state.toastTimer = null;
}

function scheduleStagePoll() {
  if (state.tornDown) return;
  clearTimeout(state.pollTimer);
  const sseOpen =
    typeof EventSource !== "undefined" &&
    state.eventSource &&
    state.eventSource.readyState === EventSource.OPEN;
  const delay = sseOpen ? STAGE_POLL_SSE_OPEN_MS : STAGE_POLL_INTERVAL_MS;
  state.pollTimer = setTimeout(async () => {
    await pollStageState();
    scheduleStagePoll();
  }, delay);
}

function connectStageEvents() {
  if (typeof window.EventSource !== "function") return;
  if (state.eventSource) {
    state.eventSource.close();
  }
  const source = new EventSource("/api/events");
  source.addEventListener("update", () => {
    pollStageState();
  });
  source.addEventListener("connected", () => {
    pollStageState();
    scheduleStagePoll();
  });
  source.addEventListener("error", () => {
    scheduleStagePoll();
  });
  projection.connect(source);
  state.eventSource = source;
}

function bindEvents() {
  window.addEventListener("pagehide", teardownStageResources);
  window.addEventListener("pointerdown", handleAudioUnlockGesture, { capture: true, passive: true });
  window.addEventListener("keydown", handleAudioUnlockGesture, { capture: true, passive: true });

  dom.stageUnlockBtn.addEventListener("click", handleAudioUnlockGesture);
  if (dom.stageTakeoverBtn) {
    dom.stageTakeoverBtn.addEventListener("click", event => {
      event.stopPropagation();
      if (!projection.preview) projection.claimPrimary();
    });
  }

  dom.avatarStageSlot.addEventListener("transitionrun", () => {
    gazeRectCache.avatarTransitioning = true;
    invalidateGazeCache({ actor: true, card: false });
  });
  dom.avatarStageSlot.addEventListener("transitionstart", () => {
    gazeRectCache.avatarTransitioning = true;
    invalidateGazeCache({ actor: true, card: false });
  });
  dom.avatarStageSlot.addEventListener("transitionend", () => {
    gazeRectCache.avatarTransitioning = false;
    invalidateGazeCache({ actor: true, card: false });
  });
  dom.avatarStageSlot.addEventListener("transitioncancel", () => {
    gazeRectCache.avatarTransitioning = false;
    invalidateGazeCache({ actor: true, card: false });
  });

  dom.stageVideo.addEventListener("loadedmetadata", () => sendVideoTelemetry());
  dom.stageVideo.addEventListener("play", () => sendVideoTelemetry({ status: "playing" }));
  dom.stageVideo.addEventListener("pause", () => {
    if (!dom.stageVideo.ended && state.videoVisible) {
      sendVideoTelemetry({ status: "paused" });
    }
  });
  dom.stageVideo.addEventListener("ended", () => {
    const activeVideo = state.latestVideoState;
    if (!activeVideo?.active || activeVideo.loop || projection.panicked()) return;
    resetEndedVideo();
    state.endedVideoCommandSeq = activeVideo.commandSeq;
    state.endedVideoFilename = state.currentVideoFilename || activeVideo.filename || "";
    void reportVideoEnded();
    if (activeVideo.endBehavior === "auto-hide") hideVideoOverlay();
  });

  dom.stagePrizeBoard.addEventListener("click", () => {
    if (canStartDraw(state.machine.phase, state.machine.stageState)) runDraw();
  });
  dom.drawMoment.addEventListener("click", () => {
    if (resolveOverlayClickAction(state.machine.phase) === "dismiss") dismissReveal();
  });
  document.addEventListener("keydown", event => {
    if (!projection.owns() || event.isComposing || event.keyCode === 229) return;
    const shortcut = mcShortcut(event);
    if (shortcut) {
      event.preventDefault();
      if (!cueAllowed(state.machine.stageState, shortcut)) return;
      if (shortcut.action === "speak-preset") {
        void postJson("/api/admin/avatar/speak", {
          presetId: shortcut.presetId,
          expectedPlaybackRevision: state.machine.stageState?.director?.playbackRevision ?? null
        }, { headers: stageAvatarHeaders(projection.stageId) }).catch(() => {});
        return;
      }
      if (shortcut.action === "draw") {
        if (!state.machine.stageState?.drawKeyLocked) void runDraw();
        return;
      }
      if (shortcut.action === "dismiss") return dismissReveal();
      if (shortcut.action === "panic-hide") {
        void projection.panic(signal => postJson("/api/admin/avatar/control", shortcut, {
          timeoutMs: 6000, signal, headers: stageAvatarHeaders(projection.stageId)
        }));
        return;
      }
      const view = state.machine.stageState;
      if (shortcut.action === "resume") {
        shortcut.revision = view?.awardRevision ?? null;
        shortcut.expectedPosition = view?.director?.position ?? null;
        shortcut.expectedFailure = view?.director?.failureId ?? null;
      }
      if (["return", "set-mode", "takeover", "resume"].includes(shortcut.action)) {
        shortcut.expectedPlaybackRevision = view?.director?.playbackRevision ?? null;
      }
      if (shortcut.action === "takeover" || (shortcut.action === "set-mode" && shortcut.mode === "live")) {
        shortcut.expectedLive = view?.director?.live;
      }
      void postJson("/api/admin/avatar/control", shortcut, {
        headers: stageAvatarHeaders(projection.stageId)
      }).catch(() => {});
      return;
    }
    if (event.shiftKey) return;
    const activeElement = document.activeElement;
    const activeTag = activeElement?.tagName || "";
    const isInteractiveTarget = Boolean(
      activeElement && activeElement !== document.body && activeElement !== document.documentElement &&
      (["BUTTON", "A", "SUMMARY"].includes(activeTag) || activeElement.getAttribute?.("role") === "button")
    );
    const keyInfo = {
      isInteractiveTarget,
      code: event.code,
      key: event.key,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      repeat: event.repeat,
      isEditableTarget: ["INPUT", "TEXTAREA", "SELECT"].includes(activeTag) || Boolean(activeElement?.isContentEditable)
    };
    const keyContext = {
      drawKeyLocked: Boolean(state.machine.stageState?.drawKeyLocked),
      stageMode: state.machine.stageState?.stageMode || "lottery",
      videoFullscreen: isVideoFullscreenActive(state.machine.stageState) || (state.videoVisible && dom.videoStage.classList.contains("is-fullscreen"))
    };
    const action = resolveKeyAction(state.machine.phase, keyInfo, keyContext);
    if (shouldSwallowKey(state.machine.phase, keyInfo, keyContext)) {
      event.preventDefault();
    }
    if (action === "draw") {
      runDraw();
    } else if (action === "next-prize" || action === "prev-prize") {
      selectPrize(directionForAction(action));
    } else if (action === "dismiss") {
      dismissReveal();
    } else if (action === "award-advance") {
      navigateStageAward("advance");
    } else if (action === "award-next") {
      navigateStageAward("next");
    } else if (action === "award-prev") {
      navigateStageAward("prev");
    }
  });
}

async function initialize() {
  try {
    preloadWorkerSprites();
    if (projection.preview) {
      updateTakeoverButton({ preview: true, primary: false, mayClaim: false, claiming: false, state: "idle" });
    }
    const initialState = await getJson("/api/state?view=stage");
    if (state.tornDown) return;
    createWorkerLine();
    state.currentRack = createRack();
    state.currentRack.classList.add("is-current-rack");
    dom.rackBay.append(state.currentRack);
    applyIncomingStageState(initialState);
    if (!state.awardVisible) {
      runRestockCycle();
    }
    connectStageEvents();
    state.avatarGazeTimer = setInterval(computeAndSendProceduralGaze, 55);
    scheduleStagePoll();
    state.telemetryTimer = setInterval(() => {
      if (state.videoVisible && !dom.stageVideo.paused) {
        sendVideoTelemetry({ status: "playing" });
      }
    }, 1000);
  } catch (error) {
    console.error("[stage] initialize failed:", error?.message || error);
    const shell = document.querySelector(".app-shell");
    shell.innerHTML = `<main class="connection-error"><div class="panel-kicker">連線異常</div><h1 class="panel-title">無法載入抽獎資料</h1><p id="connectionErrorMessage"></p><button class="primary-button" type="button" id="connectionReloadBtn">重新載入</button></main>`;
    const messageEl = shell.querySelector("#connectionErrorMessage");
    if (messageEl) messageEl.textContent = "未能連接抽獎系統，請稍候或通知工作人員";
    shell.querySelector("#connectionReloadBtn")?.addEventListener("click", () => window.location.reload());
  }
}

bindEvents();
initialize();
