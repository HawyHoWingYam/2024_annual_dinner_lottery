import "./director.css";
import { classifyTrackingRegions, createCameraPreviewController } from "./cameraPreview";
const {
  guideActionGuard, effectiveRole, formatPackInfo,
  QUICK_PRESETS, installedRoles, selectInstalledRole, presetAvailable, trimSuggestionKey, formatTrimSuggestionLabel,
  liveVoiceGuide, voiceLatencyNotice, cameraNotice, stageWarningNotice, roleNotice, roundNotice, editingField, roleChoices
} = require("./directorStatus.cjs");
const { MODES, mcShortcut, cueAllowed } = require("../lottery/mcKeys.cjs");
const { createRoundClient } = require("../lottery/roundClient.cjs");

const TRIM_STORAGE_KEY = "onigiri.admin.voiceTrimSuggestions.v1";
const isValidTrimDb = db => Number.isFinite(db) && Math.abs(db) <= 6 && Number.isInteger(db * 2);

function readTrimSuggestions() {
  try {
    const raw = JSON.parse(localStorage.getItem(TRIM_STORAGE_KEY) || "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeTrimSuggestion(key, db) {
  if (!key || !isValidTrimDb(db)) return;
  try {
    const map = readTrimSuggestions();
    if (map[key] === db) return;
    map[key] = db;
    const keys = Object.keys(map);
    if (keys.length > 40) {
      for (const old of keys.slice(0, keys.length - 40)) delete map[old];
    }
    localStorage.setItem(TRIM_STORAGE_KEY, JSON.stringify(map));
  } catch { /* Storage unavailable in private mode */ }
}

const $ = id => document.getElementById(id);
const text = (id, label) => {
  const elem = $(id);
  if (elem && elem.textContent !== label) elem.textContent = label;
};
const display = (id, visible) => { if ($(id)) $(id).hidden = !visible; };
const format = n => Number.isFinite(n) ? String(Math.round(n * 10) / 10) : "—";
const dbLabel = db => `${db > 0 ? "+" : ""}${db} dB`;
const trimSteps = Array.from({length: 25}, (_, i) => {
  const db = (i - 12) / 2;
  return [String(db), dbLabel(db)];
});
const micStates = { starting: "準備變聲中", on: "可以講嘢", returning: "交回中" };
const muteStates = { pending: "已發急停，等候確認", confirmed: "投影已確認靜音", unknown: "未能確認靜音，請核對輸出" };
const voice = { male_host: "男聲 · 雲龍", female_warm: "女聲 · 曉曼", female_lively: "女聲 · 曉佳" };
const mood = (list, key) => list?.find(m => m.id === key)?.label || "—";
const modeName = key => MODES.find(([id]) => id === key)?.[1] || "—";
const modeGroup = (from, count, title) => `
  <div class="mc-modes">
    <h3>${title}</h3>
    ${MODES.slice(from, from + count).map(([id, label, info], idx) => `
      <button class="mc-mode" type="button" data-direct="set-mode" data-mode="${id}" aria-pressed="false">
        <kbd>⇧ ${idx + from + 1}</kbd><span>${label}</span><small>${info}</small>
      </button>`).join("")}
  </div>`;
const key = label => `<kbd>⇧ ${label}</kbd>`;
const action = (id, label, extra = "", variant = "secondary") => `
  <button type="button" class="btn btn-${variant} btn-sm" data-direct="${id}" ${extra}>${label}</button>`;
const transport = () => `
  ${action("takeover", "接手", "", "accent")}
  ${action("return", "交回")}
  ${action("panic-hide", "急停 " + key("X"), "", "danger")}`;

function mount(root) {
  $("mc-round").innerHTML = `
    <div class="mc-round-id"><strong id="mc-round-text"></strong><span id="mc-round-detail"></span></div>
    <div class="mc-actions">
      ${action("draw", "開抽 " + key("D"), 'id="mc-draw"', "primary")}
      ${action("set-draw-key-lock", "鎖定舞台鍵盤", 'id="mc-key-lock" aria-pressed="false"')}
      ${action("dismiss", "結果退場 " + key("G"), 'id="mc-dismiss"')}
      ${action("redisplay", "重顯本輪", 'id="mc-replay"')}
      ${action("repair", "重建稽核檔", 'id="mc-repair"')}
      <a href="#aimc" class="btn btn-sm btn-secondary">飯糰導播台 ↓</a>
    </div>`;
  $("mc-controls").innerHTML = `
    <div id="rehearsalNotice" role="note" hidden></div>
    <div class="mc-bus">
      <div class="mc-call">
        <span class="mc-led"></span>
        <div>
          <strong id="mc-callout" role="status">連接主投影中</strong>
          <span id="mc-voice-now"></span>
        </div>
      </div>
      <div class="mc-actions">
        ${transport()}
        ${action("restore", "恢復至待命", 'id="mc-restore"')}
      </div>
    </div>
    <div class="mc-summary" aria-label="舞台狀態">
      <span id="mc-key-lock-status" role="status" hidden>鍵盤已鎖 · 防誤抽</span>
      <span id="mc-owner"></span><span id="mc-engine"></span><span id="mc-rig"></span>
      <span id="mc-unlock"></span><span id="mc-vc"></span>
      <span id="mc-offline" class="mc-good" hidden>語音 · 限本機</span>
    </div>
    <p class="mc-notice" id="mc-notice" role="status" hidden></p>
    <div class="mc-performance">
      <div class="mc-mode-grid">
        ${modeGroup(0, 3, "鏡頭追蹤")}
        ${modeGroup(3, 2, "Plan 2　無鏡頭")}
        ${modeGroup(5, 3, "Plan 3　無角色")}
      </div>
      <div class="mc-roles">
        <label>聲線<select id="aimc-voice-select" class="inline-select"></select></label>
        <label>性格<select id="mc-personality" class="inline-select"></select></label>
        <label>情緒<select id="mc-emotion" class="inline-select"></select></label>
        <div class="mc-next" id="mc-next">
          <span id="mc-role-next"></span>${action("cancel-role", "取消待切", 'id="mc-cancel-role"')}
        </div>
      </div>
      <div class="mc-presets-sfx">
        <div class="mc-quick-presets" role="group" aria-label="快速語氣預設">
          <span class="mc-label">快捷預設</span>
          ${QUICK_PRESETS.map(p => `
            <button type="button" class="btn btn-secondary btn-sm mc-preset-btn" data-direct="set-preset"
              data-personality="${p.personality}" data-emotion="${p.emotion}" aria-pressed="false"
              title="${p.detail}">${p.label}</button>`).join("")}
        </div>
        <div class="mc-sfx-controls" aria-label="舞台音效控制">
          <span class="mc-label">舞台音效</span>
          <button type="button" class="btn btn-secondary btn-sm" id="mc-sfx-mute" data-direct="toggle-sfx-mute" aria-pressed="false">音效開啟</button>
          <label class="mc-sfx-slider">音量
            <input type="range" id="mc-sfx-volume" min="0" max="100" step="5" value="75" aria-label="舞台音效音量">
            <span id="mc-sfx-volume-label">75%</span>
          </label>
          <small class="mc-sfx-note">播音時自動壓低 −8 dB</small>
        </div>
      </div>
      <section id="mc-live-guide" aria-labelledby="mc-live-guide-title" data-tone="blocked">
        <div class="mc-guide-heading">
          <strong id="mc-live-guide-title">現場變聲引導</strong>
          <span id="mc-live-guide-step">等待主投影</span>
        </div>
        <div class="mc-guide-meta">
          <span id="mc-guide-voice-active"></span>
          <span id="mc-guide-voice-next" hidden></span>
          <span id="mc-guide-engine"></span>
          <span id="mc-guide-mic"></span>
        </div>
        <p id="mc-live-guide-summary" role="status">請先開啟主投影分頁</p>
        ${action("live-guide-action", "等待主投影", 'id="mc-live-guide-btn" aria-describedby="mc-live-guide-summary" disabled', "primary")}
      </section>
      <section id="mc-camera-monitor" aria-labelledby="mc-camera-title" hidden>
        <div class="mc-camera-heading">
          <strong id="mc-camera-title">鏡頭監察 · 只限後台</strong>
          ${action("toggle-camera-preview", "開啟鏡頭預覽", 'id="mc-camera-preview-toggle" aria-controls="mc-camera-monitor-body" aria-expanded="false" disabled')}
        </div>
        <div id="mc-camera-monitor-body" hidden>
          <canvas id="mc-camera-canvas" width="320" height="180" aria-label="鏡頭預覽"></canvas>
          <div>
            <div id="mc-camera-regions"></div>
            <p id="mc-camera-hint" role="status"></p>
            <small id="mc-camera-meta"></small>
          </div>
        </div>
      </section>
      <div class="mc-reading">
        <div class="mc-spot">
          <span class="mc-label" id="mc-step">播報</span><strong id="mc-speech"></strong>
          <small id="mc-last"></small>
        </div>
        <div class="mc-actions">
          ${action("pause", "停聲 " + key("P"))}
          ${action("resume", "繼續 " + key("R"), "", "primary")}
          ${action("retry", "重試", 'id="mc-retry"')}
          ${action("skip", "跳過", 'id="mc-skip"')}
          <span id="mc-pick">
            <select id="mc-position" aria-label="指定繼續位置" class="inline-select"></select>
            ${action("read-from", "由此讀起")}
          </span>
        </div>
      </div>
    </div>
    <details class="mc-setup" id="mc-setup">
      <summary>咪高峰、鏡頭與演出監測 <span id="mc-perf"></span></summary>
      <div class="mc-setup-body">
        <div class="mc-routes">
          <label>咪高峰輸入<select id="mc-input" class="inline-select"></select></label>
          <label>MC 聲音輸出<select id="mc-output" class="inline-select"></select></label>
          <label>Studio 鏡頭<select id="mc-camera" class="inline-select"></select></label>
        </div>
        <div class="mc-actions">
          ${action("refresh-devices", "授權咪高峰並列出裝置")}
          ${action("set-devices", "套用裝置", "", "primary")}
          ${action("sound-check", "變聲自檢")}
          ${action("preload-tracking", "預載追蹤模型")}
          <button type="button" class="btn btn-secondary btn-sm" id="mc-camera-open" data-preview-action="open"
            aria-controls="mc-camera-monitor" disabled>開啟鏡頭預覽</button>
          ${action("calibrate", "校正姿勢")}
          ${action("reconnect-camera", "重連鏡頭")}
          ${action("stop-camera", "關閉鏡頭")}
          ${action("retry-rig", "重試角色")}
        </div>
        <p id="mc-device-report" class="cell-sub"></p>
        <div class="mc-aec-row">
          <label class="mc-checkbox-label">
            <input type="checkbox" id="mc-aec-ns" checked>
            <span>啟用 WebRTC 回音消除與降噪（AEC/NS）</span>
          </label>
          <span id="mc-aec-status" class="cell-sub"></span>
        </div>
        <p class="cell-sub">耳麥建議：請使用有線 USB / 3.5mm 頭戴式耳麥或獨立聲卡；藍牙耳麥 HFP 通話模式可能降質，且瀏覽器無法單憑取樣率準確偵測。現場 PA 有回音時請保持開啟 AEC/NS；切換後須重新進行「變聲自檢」。</p>
        <div class="mc-routes mc-calibration">
          <label>接咪音量調整<select id="mc-trim" class="inline-select" aria-describedby="mc-trim-report"></select></label>
          <div class="mc-actions">
            ${action("set-live-trim", "套用接咪音量")}
            <button type="button" class="btn btn-secondary btn-sm" id="mc-trim-recall" data-direct="apply-trim-suggestion" hidden></button>
          </div>
          <p class="mc-next" id="mc-trim-report" role="status"></p>
        </div>
        <p class="cell-sub">只調整目前聲線下次接咪的變聲音量。先由 0 dB 試聲，每格 0.5 dB。更換咪、輸出或重開主投影後要重新校準。</p>
        <div class="mc-telemetry">
          <div><b>投影畫面</b><span id="mc-stage-fps"></span></div>
          <div><b>角色畫面</b><span id="mc-actor-fps"></span></div>
          <div><b>追蹤模型</b><span id="mc-preload"></span></div>
          <div><b>鏡頭追蹤</b><span id="mc-tracking"></span></div>
          <div><b>變聲回傳</b><span id="mc-voice-ms"></span></div>
        </div>
        <p class="cell-sub">投影上按一下啟用聲音。變聲自檢只確認模型及輸入裝置可用，請先在綵排接手試聲。鏡頭需手動啟動，追蹤異常只會警告。數據為軟件量測。</p>
        <div class="mc-packs">
          <span id="mc-pack-info"></span>
          ${action("refresh-pack", "重新核對音庫")}
        </div>
        <p id="mc-missing" class="cell-sub"></p>
      </div>
    </details>`;
}

function setOptions(id, rows, selected, key, syncFocused = false) {
  const el = $(id);
  const hash = key || JSON.stringify(rows);
  if (el._key !== hash) {
    el.replaceChildren(...rows.map(([value, label]) => new Option(label, value)));
    el._key = hash;
    el.value = selected;
  } else if (selected !== undefined && (syncFocused || document.activeElement !== el) && el.value !== selected) {
    el.value = selected;
  }
}
function phaseLabel(s) {
  const d = s.director;
  if (!s.avatar.enabled) return muteStates[d.mute] || "急停維持中";
  if (s.videos?.active?.active) return "影片播放期間停聲";
  if (!d.stage.connected) return "未有主投影";
  if (d.pendingLive) return "讀完當前一句就接手";
  if (d.live !== "off") return micStates[d.live];
  if (s.voidPrompt === "auto" || (d.active?.kind === "void" && s.drawBlocked)) {
    return d.active?.kind === "void" ? "補抽提示中 · 播完再換獎或開抽" : "補抽提示已排隊 · 暫停換獎及開抽";
  }
  if (s.voidPrompt === "manual") return "補抽聲卡 · 播完再開抽";
  if (d.active) return ({ loading: "準備音檔", sent: "等候起播", playing: "播報中" })[d.active.status];
  if (d.mode === "human") return "真人獨立主持";
  if (d.mode === "video") return "影片待選";
  if (d.paused) return "已停聲";
  return "待命";
}

export function setupDirector({ root, state, request, refresh, error, control, speak, blocked, confirm }) {
  mount(root);
  function keyboardNotice(el) {
    const note = $("mc-keyboard-note");
    const hidden = String(!editingField(el));
    if (note && note.getAttribute("aria-hidden") !== hidden) note.setAttribute("aria-hidden", hidden);
  }
  root.addEventListener("focusin", event => keyboardNotice(event.target));
  root.addEventListener("focusout", event => keyboardNotice(event.relatedTarget));
  const choices = roleChoices();
  function syncChoice(id, rows, value) {
    setOptions(id, rows, value, undefined, true);
    const el = $(id), busy = String(choices.waiting(id));
    if (el.getAttribute("aria-busy") !== busy) el.setAttribute("aria-busy", busy);
  }
  function syncRoles({director: d, avatar: a}) {
    const { voiceId, personality, emotion } = effectiveRole(d, a, choices);
    const roles = installedRoles(d);
    const byVoice = roles?.filter(r => r.voiceId === voiceId);
    syncChoice("aimc-voice-select", a.voices
      .filter(v => (!d.rehearsal?.demoVoices || v.id !== "female_warm") && (!roles || roles.some(r => r.voiceId === v.id)))
      .map(v => [v.id, voice[v.id] || v.label]), voiceId);
    syncChoice("mc-personality", d.personalities
      .filter(v => !byVoice || byVoice.some(r => r.personality === v.id))
      .map(v => [v.id, v.label]), personality);
    syncChoice("mc-emotion", d.emotions
      .filter(v => !byVoice || byVoice.some(r => r.personality === personality && r.emotion === v.id))
      .map(v => [v.id, v.label]), emotion);
  }
  function choose(id, value, cmd) {
    const { director, avatar } = state();
    const roles = installedRoles(director);
    let finish;
    if (roles) {
      const fields = { "aimc-voice-select": "voiceId", "mc-personality": "personality", "mc-emotion": "emotion" };
      const field = fields[id];
      // Build the preset from the server-accepted role so an unconfirmed choice in
      // another selector is never sent and keeps its own pending token.
      const base = {
        voiceId: avatar.voiceId, personality: director.personality, emotion: director.emotion, ...director.pendingRole
      };
      const role = selectInstalledRole(roles, base, field, value);
      if (!role) return syncRoles(state());
      cmd = { action: "set-preset", ...role };
      finish = choices.beginAll(Object.entries(fields)
        .filter(([depId, depField]) => depId !== id && !choices.waiting(depId) && role[depField] !== base[depField])
        .map(([depId, depField]) => [depId, role[depField]])
        .concat([[id, value]]));
      syncRoles(state());
    } else {
      finish = choices.begin(id, value);
      $(id).setAttribute("aria-busy", "true");
    }
    // Dispatch immediately: per-edit tokens from begin()/beginAll() already keep
    // a slow or held request from overwriting a newer selection, so one hung
    // role POST must never block the other role dropdowns.
    return apply(cmd).finally(() => {
      // Also roll back a rejected selection to the latest accepted snapshot,
      // which may already include a change from the other console.
      finish();
      if (state()?.director) syncRoles(state());
    });
  }
  let previewStatus = { enabled: false };
  const previewToggle = $("mc-camera-preview-toggle");
  const previewOpen = $("mc-camera-open");
  const preview = createCameraPreviewController({
    canvas: $("mc-camera-canvas"),
    onStatus(status) {
      previewStatus = status;
      renderMonitor(state()?.director);
      if (status.reason === "unsupported") error("此瀏覽器未能開啟鏡頭預覽");
    }
  });
  function renderMonitor(d) {
    const { enabled, receiving, tracking } = previewStatus;
    display("mc-camera-monitor", enabled || ["face", "upper", "full"].includes(d?.mode));
    display("mc-camera-monitor-body", enabled);
    previewToggle.setAttribute("aria-expanded", String(enabled));
    text("mc-camera-preview-toggle", enabled ? "關閉鏡頭預覽" : "開啟鏡頭預覽");
    text("mc-camera-open", enabled ? "查看鏡頭監察" : "開啟鏡頭預覽");
    if (!enabled) return;
    const active = !!d?.stage.cameraActive;
    const { regions, hint } = classifyTrackingRegions(tracking?.mode || d?.mode, tracking, active);
    const row = $("mc-camera-regions");
    const states = { ok: "正常", stale: "未偵測", latched: "已鎖定", unused: "未使用" };
    const signature = regions.map(r => r.state).join(" ");
    if (row.dataset.states !== signature) {
      row.dataset.states = signature;
      row.replaceChildren(...regions.map(({ label, state }) => {
        const pill = document.createElement("span");
        pill.dataset.state = state;
        pill.textContent = label + " · " + states[state];
        return pill;
      }));
    }
    text("mc-camera-hint", active && !receiving ? "等候主投影傳送鏡頭畫面…" : hint);
    const meta = [format(tracking?.fps) + " fps"];
    for (const [key, label] of [["face", "面部"], ["pose", "身體"], ["hand", "手部"]]) {
      const device = tracking?.delegates?.[key];
      if (device === "GPU" || device === "CPU") meta.push(label + " " + device);
    }
    text("mc-camera-meta", receiving ? meta.join(" · ") : "");
  }
  previewOpen.addEventListener("click", () => {
    preview.start();
    if (previewStatus.enabled) {
      previewToggle.focus({ preventScroll: true });
      $("mc-camera-monitor").scrollIntoView({ block: "nearest" });
    }
  });
  window.addEventListener("pagehide", () => preview.stop("pagehide"));

  let guideOpening = false;
  $("mc-setup").addEventListener("toggle", event => {
    if (event.currentTarget.open) event.currentTarget.scrollIntoView({ block: "nearest", behavior: guideOpening ? "smooth" : "instant" });
    guideOpening = false;
  });
  const rounds = createRoundClient({ onError: error, onRefresh: refresh });
  // Keep each operator's choice across telemetry updates, until the list or cursor changes.
  const readKey = (s, p) => p ? JSON.stringify([s.serverEpoch, s.version, p.revision, p.next, p.total, !!p.needsReview]) : "none";
  function readPosition(s, p) {
    const select = $("mc-position");
    if (!p || select._key !== readKey(s, p) || !/^(0|[1-9]\d*)$/.test(select.value)) return null;
    const index = Number(select.value);
    return index < p.total && index < p.titles.length ? index : null;
  }
  let guideBusy = false;
  const guideGuard = guideActionGuard();
  const guideBtn = $("mc-live-guide-btn");
  guideBtn.addEventListener("pointerdown", event => {
    if (event.isPrimary === false || (event.button && event.button !== 0)) return;
    guideGuard.arm(guideBtn.dataset.guideAction, guideBtn.disabled);
  });
  guideBtn.addEventListener("keydown", event => {
    if (event.repeat) return;
    if (event.key === "Enter" || event.key === " " || event.code === "Space") {
      guideGuard.arm(guideBtn.dataset.guideAction, guideBtn.disabled);
    }
  });
  guideBtn.addEventListener("pointercancel", guideGuard.cancel);
  guideBtn.addEventListener("blur", guideGuard.cancel);
  let deviceEdit = 0;
  const deviceDraft = () => ({
    input: $("mc-input").value, output: $("mc-output").value, camera: $("mc-camera").value
  });
  function renderGuide(s) {
    const guide = liveVoiceGuide(s, deviceDraft());
    const btn = $("mc-live-guide-btn");
    $("mc-live-guide").dataset.tone = guide.tone;
    text("mc-live-guide-step", guide.step);
    text("mc-live-guide-summary", guide.summary);
    // The legacy guide still includes the retired microphone shortcuts.
    text("mc-live-guide-btn", guideBusy ? "套用並自檢中…" : guide.buttonLabel.replace(/ \(Shift\+[MB]\)$/, ""));
    btn.dataset.guideAction = guide.action || "";
    btn.disabled = guideBusy || guide.disabled;
  }

  let deviceSignature = "";
  let previousDevices = "";
  let trimSignature = "";
  let lastTrimKey = null;
  let lastPress = 0;
  function render(s = state()) {
    if (!s?.director) {
      preview.stop("stopped");
      return renderGuide(s);
    }
    const { director: d, avatar: a } = s;
    const { stage: st, pack = {}, progress: p, pendingRole: pending } = d;
    const camera = ["face", "upper", "full"].includes(d.mode);
    const noSound = ["video", "human"].includes(d.mode);
    const disabled = !a.enabled;
    const panic = disabled || d.panicked;
    preview.syncContext({ cameraActive: !!st.cameraActive, panic, connected: st.connected });
    renderMonitor(d);
    previewOpen.disabled = panic || !st.connected;
    const devicesBlocked = d.rehearsal && !d.rehearsal.enableDevices;
    display("rehearsalNotice", !!d.rehearsal);
    display("mc-offline", !!d.offline);
    root.querySelectorAll('[data-action="avatar-prebake"]').forEach(btn => {
      btn.hidden = !!d.offline;
      btn.disabled = !!d.offline;
    });
    root.querySelectorAll('[data-offline-only="true"]').forEach(el => {
      el.hidden = !d.offline;
    });
    text("aimc-adhoc-title", d.offline ? "本機預錄短句插播（離線音庫模式）" : "本機短句插播");
    text("aimc-adhoc-desc", d.offline
      ? "僅播放已核對之本機音庫稿件（離線不即時合成）；現場即興發言請按「接手」。"
      : "輸入已備妥音檔的台詞。未有對應音檔時留在本機，亦可接手即興發言。");
    const unlockNeeded = Boolean(st.connected && !st.audioReady && !noSound);
    const unlockBanner = $("stage-audio-unlock-banner");
    if (unlockBanner && unlockBanner.hidden === unlockNeeded) {
      unlockBanner.hidden = !unlockNeeded;
    }
    if (d.rehearsal) text("rehearsalNotice", [
      "隔離綵排",
      d.rehearsal.demoBackup ? "男女聲 70 組試聽，3A 粵語備播" :
        d.rehearsal.demoVoices ? "男女聲 70 組試聽，備援為測試音" : "所有對白為測試音",
      ...(d.rehearsal.demoWhole ? ["全句試演 · 元氣＋興奮 · 倒數／祝賀／加碼" +
        (d.rehearsal.demoExtra ? "／合照／補抽" : "")] : []),
      ...(d.rehearsal.demoAuto ? ["自動主持 · 開獎／補抽／單人及多人祝賀／頒獎開場"] : []),
      devicesBlocked ? "咪及鏡頭已鎖定。試用裝置請加 -EnableDevices 重開" : "按需要手動啟用裝置"
    ].join("　·　"));
    const backup = root.querySelector('[data-direct="set-mode"][data-mode="audio"]');
    if (backup) {
      const [, actual, description] = MODES.find(([id]) => id === "audio");
      const label = d.rehearsal ? (d.rehearsal.demoBackup ? "3A 粵語備播" : "3A 測試音") : actual;
      const info = d.rehearsal ? (d.rehearsal.demoBackup ? "虛構名單及主持對白" : "只發出綵排提示音") : description;
      for (const [tag, value] of [["span", label], ["small", info]]) {
        const node = backup.querySelector(tag);
        if (node.textContent !== value) node.textContent = value;
      }
    }
    const busy = Boolean(d.active || d.live !== "off");
    const active = Boolean(st.connected && a.enabled && !a.suppressedByVideo);
    const pendingMic = d.pendingLive || d.pendingMode === "live";
    const isLive = d.live === "on";
    const held = !!p?.needsReview;
    document.querySelectorAll('[data-action="avatar-cmd"][data-cmd="set-expression"]').forEach(btn => {
      btn.disabled = !cueAllowed(s, {action: "set-expression"});
      btn.title = d.active?.kind === "name" ? "讀名期間維持原有姿勢" : "";
    });
    const progress = p && p.next < p.total;
    const status = phaseLabel(s);
    const live = $("mc-controls").querySelector(".mc-bus");
    live.dataset.state = disabled ? "panic" : isLive ? "live" : "ready";
    text("mc-callout", status);
    text("mc-dock-status", status);
    keyboardNotice(document.activeElement);
    text("mc-voice-now", [d.mode === "audio" && d.rehearsal
      ? (d.rehearsal.demoBackup ? "3A 粵語備播" : "3A 測試音") : modeName(d.mode), voice[a.voiceId], mood(d.personalities, d.personality),
      mood(d.emotions, d.emotion)].join("　/　"));
    const flags = [
      ["mc-owner", "主投影", st.connected, "未連接"],
      ["mc-engine", "Studio", a.live2dHealth?.online, d.studioDisabled ? "已停用" : "離線"],
      ["mc-rig", "飯糰", st.rigReady, d.noRig || d.studioDisabled ? "已停用" : "未有首幀"],
      ["mc-unlock", "音訊", st.audioReady, "待解鎖"],
      ["mc-vc", "變聲", st.liveReady, devicesBlocked ? "綵排鎖定" : d.voiceDisabled ? "已停用" : "未測試"]
    ];
    for (const [id, label, good, reason] of flags) {
      $(id).classList.toggle("mc-good", !!good);
      text(id, label + " · " + (good ? "就緒" : reason));
    }
    const slow = st.connected && st.stageP95 > 24;
    const warn = [
      d.message, d.settingsWarning, s.awards?.errors?.length && "頒獎名單待核對，請先修正或匯入", !st.connected && "請先開啟正式主投影",
      st.connected && !st.audioReady && !noSound && "請在主投影空白位置按一下啟用聲音",
      stageWarningNotice(st.warning), camera && (cameraNotice(st.cameraWarning) || (!st.cameraActive && "鏡頭未啟動，可手動重連")),
      d.pendingMode && "當句結束後切到" + modeName(d.pendingMode),
      st.rigReady && !st.cameraActive && d.mode === "live" && d.live === "off" && "請設定變聲後按接手",
      pack.error, pack.pendingRefresh && "待環節完成後核對新音庫",
      roleNotice(d, a), d.mode === "audio" && !a.cacheCoverage?.verified && "核音備援未齊，缺檔時會停聲",
      st.glitches > 0 && d.live === "on" && "即時變聲緩衝曾經中斷，請核對收音及電腦負荷",
      slow && "主投影幀時間偏高，請將投影移至獨立視窗並保持可見，再核對電腦負荷"
    ].filter(Boolean);
    text("mc-notice", [...new Set(warn)].join("　·　"));
    display("mc-notice", !!warn.length);
    display("mc-restore", disabled);
    syncRoles(s);
    for (const id of ["aimc-voice-select", "mc-personality", "mc-emotion"]) $(id).disabled = disabled;
    const targetVoice = pending?.voiceId ?? a.voiceId;
    const targetPersonality = pending?.personality ?? d.personality;
    const targetEmotion = pending?.emotion ?? d.emotion;
    text("mc-role-next", pending ? "下輪切換　" + voice[pending.voiceId] + " · " + mood(d.personalities, pending.personality) +
      (pending.emotion ? " · " + mood(d.emotions, pending.emotion) : "")
      : "聲線、性格在整輪結束後切換。姓名維持清晰穩定。");
    display("mc-cancel-role", !!pending);
    const sfxMuted = Boolean(d.sfxMuted);
    const sfxVolume = Number.isFinite(d.sfxVolume) ? Math.max(0, Math.min(1, d.sfxVolume)) : 0.75;
    const sfxMuteBtn = $("mc-sfx-mute");
    if (sfxMuteBtn) {
      sfxMuteBtn.setAttribute("aria-pressed", String(sfxMuted));
      const nextMuteLabel = sfxMuted ? "音效已靜音" : "音效開啟";
      if (sfxMuteBtn.textContent !== nextMuteLabel) sfxMuteBtn.textContent = nextMuteLabel;
    }
    const sfxSlider = $("mc-sfx-volume");
    const sfxPct = Math.round(sfxVolume * 100);
    if (sfxSlider) {
      sfxSlider.disabled = disabled || sfxMuted;
      if (document.activeElement !== sfxSlider && sfxSlider.value !== String(sfxPct)) sfxSlider.value = String(sfxPct);
    }
    text("mc-sfx-volume-label", sfxMuted ? "靜音" : `${sfxPct}%`);
    const position = progress ? `位置 ${p.next + 1}` : "頁末";
    text("mc-step", p ? `本頁本次已完成 ${p.completed ?? 0} / ${p.total} · ${position}${p.displayOnly ? " · 只顯示" : ""}`
      : d.segment === "draw" ? "抽獎氣氛" : "播報");
    text("mc-speech", d.active?.text || (isLive ? "真人接手中" : d.failed?.text ||
      (progress ? "下一句　" + p.titles[p.next] : p ? "本頁完結" : "等候下一句")));
    text("mc-last", d.queued ? "等候插播　" + d.queued : d.lastEnded ? "最後播畢　" + d.lastEnded : "");
    display("mc-pick", !!p?.total);
    display("mc-retry", !!d.failed);
    const canSkip = !!(progress || d.failed);
    display("mc-skip", canSkip);
    text("mc-skip", d.failed && !d.failed.atPosition ? "略過失敗插播" :
      progress ? `跳過第 ${p.next + 1} 句` : "跳過");
    const positionKey = readKey(s, p);
    if ($("mc-position")._key !== positionKey) {
      const rows = p ? p.titles.map((t, i) => [i, (i + 1) + " · " + t]) : [];
      const autoSelect = !held && progress && Number.isInteger(p.next) && p.next >= 0 && p.next < rows.length;
      if (rows.length && !autoSelect) rows.unshift(["", held ? "待核對 · 請選擇位置" : "頁末 · 請選擇位置"]);
      setOptions("mc-position", rows, autoSelect ? String(p.next) : "", positionKey);
    }
    const byKind = kind => (st.devices || []).filter(x => x.kind === kind && !["default", "communications"].includes(x.id));
    const selected = st.selected || {};
    const devices = JSON.stringify(st.devices);
    const fingerprint = JSON.stringify(selected);
    if (devices !== previousDevices || deviceSignature !== fingerprint) {
      for (const [id, kind, first] of [
        ["input", "audioinput", ["", "未選擇咪高峰"]],
        ["output", "audiooutput", ["", "系統預設輸出"]],
        ["camera", "videoinput", ["", "預設鏡頭"]]
      ]) {
        const el = "mc-" + id;
        const rows = [first, ...(id === "input" ? [["default", "系統預設咪高峰"]] : []),
          ...byKind(kind).map((v, i) => [v.id, v.label || "裝置 " + (i + 1)])];
        const old = deviceSignature === fingerprint ? $(el).value : selected[id];
        setOptions(el, rows, rows.some(([key]) => key === old) ? old : "");
      }
      deviceSignature = fingerprint;
      previousDevices = devices;
    }
    const aecNs = selected.aecNs !== false;
    const aecEl = $("mc-aec-ns");
    if (aecEl) {
      aecEl.disabled = !active || busy || pendingMic || devicesBlocked || d.voiceDisabled;
      if (document.activeElement !== aecEl) aecEl.checked = aecNs;
    }
    text("mc-aec-status", aecNs ? "已開啟（防回音與環境降噪）" : "已關閉（直通原始收音，請先試聲）");
    const applied = st.voiceTrim?.[a.voiceId] ?? 0;
    const signature = JSON.stringify([a.voiceId, st.trimRevision, applied]);
    const trimKey = trimSuggestionKey({ voiceId: a.voiceId, stage: st });
    if (signature !== trimSignature) {
      // Save a confirmed edit only on the same verified route. A new model can
      // initially report the old session trim, which is not a calibration for it.
      if (trimKey && trimKey === lastTrimKey && Object.hasOwn(st.voiceTrim || {}, a.voiceId)) {
        writeTrimSuggestion(trimKey, st.voiceTrim[a.voiceId]);
      }
      trimSignature = signature;
      setOptions("mc-trim", trimSteps, String(applied), signature);
    }
    lastTrimKey = trimKey;
    const savedTrimDb = trimKey ? readTrimSuggestions()[trimKey] : undefined;
    const routeMatches = () => ["input","output"].every(k => $("mc-" + k).value === (selected[k] || ""));
    const trimEnabled = active && !devicesBlocked && !busy && !pendingMic && !d.voiceDisabled &&
      !!selected.input && !!st.trimRevision && routeMatches();
    const draft = Number($("mc-trim").value);
    $("mc-trim").disabled = !trimEnabled;
    const recallBtn = $("mc-trim-recall");
    if (recallBtn) {
      const showRecall = Boolean(trimKey && isValidTrimDb(savedTrimDb) && savedTrimDb !== applied);
      recallBtn.hidden = !showRecall;
      if (showRecall) {
        recallBtn.dataset.trimDb = String(savedTrimDb);
        const recallText = formatTrimSuggestionLabel(savedTrimDb);
        if (recallBtn.textContent !== recallText) recallBtn.textContent = recallText;
      } else {
        delete recallBtn.dataset.trimDb;
      }
    }
    const hint = !selected.input || !routeMatches() ? "請先套用裝置" : busy || pendingMic ? "停聲後可調整"
      : draft !== applied ? "未套用 " + dbLabel(draft) : "已套用";
    text("mc-trim-report", `${voice[a.voiceId]}　${dbLabel(applied)}　·　${hint}`);
    const fps = (f, pct, peak) => `${format(f)} fps · P95 ${format(pct)} ms · 最長 ${format(peak)} ms`;
    text("mc-stage-fps", fps(st.stageFps, st.stageP95, st.stageMax));
    text("mc-actor-fps", fps(st.fps, st.p95, st.maxFrame));
    const pace = n => Number.isFinite(n) ? format(n) + " fps" : "量度中";
    const actorPace = d.noRig ? "已隱藏" : st.rigReady ? pace(st.fps) : "未就緒";
    text("mc-perf", st.connected ? `主投影 ${pace(st.stageFps)}　·　角色 ${actorPace}` : "未連接投影");
    const regionAge = d.mode === "full" ? "　左腳 " + format(st.leftFootAgeMs) + "　右腳 " + format(st.rightFootAgeMs) : "";
    const bodyAge = d.mode === "face" ? "" : "　左手 " + format(st.leftHandAgeMs) + "　右手 " + format(st.rightHandAgeMs) + "　身體 " + format(st.poseAgeMs) + regionAge;
    const preload = { loading: "預載中，未開鏡頭", ready: "已預載，未開鏡頭", cancelled: "預載中止，請稍後重試",
      unavailable: "未能預載，仍可手動啟動追蹤" };
    text("mc-preload", st.cameraActive ? "鏡頭使用中" :
      Object.hasOwn(preload, st.trackerPreload) ? preload[st.trackerPreload] : "開場前可預載，毋須開鏡頭");
    const delegateSummary = st.delegates && Object.keys(st.delegates).length
      ? "　·　運算 " + Object.entries(st.delegates).map(([k, v]) => `${k}:${v}`).join(" / ") +
        (st.requestedDelegate === "GPU" && Object.values(st.delegates).includes("CPU") ? "（已降級 CPU）" : "")
      : "";
    text("mc-tracking", camera ? "鏡頭 " + format(st.cameraFps) + " fps　·　已略過 " + format(st.dropped) +
      " 幀　·　分析 fps　臉 " + format(st.faceFps) + "　身體 " + format(st.poseFps) + "　手 " + format(st.handFps) +
      "　·　有效樣本距今 ms　畫面 " + format(st.frameAgeMs) + "　臉 " + format(st.faceAgeMs) + bodyAge + delegateSummary : "鏡頭停用");
    const latencyNotice = voiceLatencyNotice(st.engine);
    text("mc-voice-ms", (st.engine || "LLVC") + " · 回傳 " + format(st.vcMs) + " ms · 近期最慢 " + format(st.vcPeakMs) +
      " ms · 緩衝 " + format(st.reserveMs) + " ms · 預計輸出 " + format(st.audioLatencyMs) +
      " ms · 緩衝中斷 " + format(st.glitches) + " 次" +
      (st.glitches ? " · 最長空隙 " + format(st.maxGapMs) + " ms · 溢出 " + format(st.queueDrops) + " 段" : "") +
      (latencyNotice ? " · ⚠ " + latencyNotice : ""));
    const mic = st.voiceDevice || (selected.input ? "預設咪高峰" : "未選擇");
    text("mc-guide-voice-active", "目前生效聲線 · " + (voice[a.voiceId] || a.voiceId || "—"));
    text("mc-guide-voice-next", pending ? "下輪生效 · " + (voice[targetVoice] || targetVoice) : "");
    display("mc-guide-voice-next", !!pending);
    text("mc-guide-engine", "變聲引擎 · " + (st.engine || "待自檢") + (latencyNotice ? " · ⚠ " + latencyNotice : ""));
    text("mc-guide-mic", "咪高峰 · " + mic);
    renderGuide(s);
    text("mc-device-report", `輸入　${mic}　　輸出　${st.output || "系統預設"}　·　改鏡頭後請按重連`);
    text("mc-pack-info", formatPackInfo(d));
    const cov = a.cacheCoverage || {};
    text("mc-missing", cov.invalidAwards ? "頒獎名單待修正，未能核對本機音檔" :
      `本機音檔 ${cov.readyTotal || 0} / ${cov.totalExpected || 0}　${d.rehearsal ? "只供綵排" : cov.verified ? "版本已核對" : "未有完整核音標記"}` +
      (cov.missingKeys?.length ? "　缺少 " + cov.missingKeys.slice(0, 5).join("、") : ""));

    void rounds.sync(s);
    const r = s.round;
    const notice = roundNotice(s);
    const opened = notice?.active;
    const prize = s.stats?.prizes?.find(q => q.prizeId === s.selectedPrizeId);
    text("mc-round-text", s.storageError ? "主檔待核對，已停止抽獎" :
      opened ? [notice.title, notice.prize].filter(Boolean).join("　") : s.stageMode === "award" ? "頒獎中" : prize ? "準備抽出　" + prize.itemName : "沒有待抽獎項");
    text("mc-round-detail", s.storageError || (s.auditPending ? "稽核檔待重建" : r ?
      notice.detail + " · " + notice.title :
      st.connected ? "主投影已連接" : "等待主投影連接"));
    display("mc-repair", !!s.auditPending);
    display("mc-dismiss", !!opened);
    display("mc-replay", !!r && r.status !== "completed");
    display("mc-draw", !opened && s.stageMode === "lottery");
    const locked = Boolean(s.drawKeyLocked);
    text("mc-key-lock", locked ? "解除舞台鍵盤鎖" : "鎖定舞台鍵盤");
    $("mc-key-lock").setAttribute("aria-pressed", String(locked));
    display("mc-key-lock-status", locked);
    const allowed = {
      "set-draw-key-lock": true,
      "panic-hide": true, restore: disabled, "cancel-role": true,
      draw: !locked && st.connected && !s.drawBlocked && !!prize && !rounds.busy && !blocked(),
      dismiss: r?.status === "started" && !!r.revealedAt && st.phase === "holding",
      redisplay: !!opened && !rounds.busy && !!st.connected && !pendingMic && !d.pendingMode,
      repair: !!s.auditPending,
      "set-mode": !disabled, "set-preset": !disabled, "toggle-sfx-mute": !disabled,
      "toggle-camera-preview": !previewOpen.disabled,
      "stop-camera": !!st.connected && camera,
      "preload-tracking": active && !busy && !camera && !d.noRig && st.rigReady && !st.cameraActive &&
        !s.videos?.active?.active && !d.studioDisabled && st.trackerPreload !== "loading",
      calibrate: !!st.cameraActive && camera, "reconnect-camera": camera && active && !d.studioDisabled,
      "refresh-pack": !busy && !d.segment, "retry-rig": active && !d.noRig && !d.studioDisabled,
      "set-live-trim": trimEnabled && applied !== draft,
      "apply-trim-suggestion": trimEnabled && isValidTrimDb(savedTrimDb) && savedTrimDb !== applied,
      "refresh-devices": active && !busy, "set-devices": active && !busy, "sound-check": active && !busy && !!selected.input && !d.voiceDisabled,
      takeover: active && !d.noRig && d.live === "off" && !pendingMic && !d.voiceDisabled,
      return: active && (pendingMic || ["on", "starting"].includes(d.live)),
      pause: active && !noSound, resume: active && !busy && !noSound && !held && (progress || d.paused),
      "read-from": active && !busy && !noSound && readPosition(s, p) !== null,
      skip: active && !busy && !noSound && !held && canSkip,
      retry: active && !busy && !noSound && !held && !!d.failed
    };
    root.querySelectorAll("[data-direct]").forEach(btn => {
      const id = btn.dataset.direct;
      if (id === "live-guide-action") return;
      if (id === "set-mode") btn.setAttribute("aria-pressed", String(d.mode === btn.dataset.mode));
      let presetBlocked = false;
      if (id === "set-preset") {
        const p = { personality: btn.dataset.personality, emotion: btn.dataset.emotion };
        const covered = presetAvailable(d, targetVoice, p);
        presetBlocked = !covered;
        btn.setAttribute("aria-pressed", String(targetPersonality === p.personality && targetEmotion === p.emotion));
        btn.title = covered ? `${mood(d.personalities, p.personality)} · ${mood(d.emotions, p.emotion)}` : "目前音庫未安裝此聲線的預設組合";
      }
      const needsDevice = ["takeover", "sound-check", "refresh-devices", "set-devices", "apply-trim-suggestion", "calibrate", "reconnect-camera", "preload-tracking"].includes(id) ||
        (id === "set-mode" && ["live", "face", "upper", "full"].includes(btn.dataset.mode));
      btn.disabled = !allowed[id] || presetBlocked || (devicesBlocked && needsDevice) || (id === "set-mode" &&
        ((d.voiceDisabled && btn.dataset.mode === "live") ||
         (d.studioDisabled && ["face", "upper", "full"].includes(btn.dataset.mode))));
    });
  }

  async function applyAndCheck(s, draft) {
    const edit = deviceEdit;
    const previous = s.director.stage.selected || {};
    const { input, output, camera } = draft;
    guideBusy = true;
    renderGuide(s);
    let timer, sleepTimer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("主投影未確認裝置，請核對後再試")), 3500);
    });
    timeout.catch(() => {});
    const race = promise => {
      const pending = Promise.resolve(promise);
      pending.catch(() => {});
      return Promise.race([pending, timeout]);
    };
    const sleep = ms => new Promise(resolve => {
      clearTimeout(sleepTimer);
      sleepTimer = setTimeout(() => {
        sleepTimer = undefined;
        resolve();
      }, ms);
    });
    try {
      // The control response alone cannot confirm that Stage applied the route.
      const result = await race(control({ action: "set-devices", input, output, camera }));
      if (result === false || result?.ok === false) return error("未能套用裝置，請核對後再試");
      for (let tick = 1; ; tick++) {
        const latest = state();
        const d = latest?.director;
        const current = deviceDraft();
        const guide = liveVoiceGuide(latest, draft);
        if (blocked() || guide.disabled || guide.action === "return" || d.active ||
            latest.serverEpoch !== s.serverEpoch || d.panicRevision !== s.director.panicRevision ||
            d.playbackRevision !== s.director.playbackRevision || latest.avatar.voiceId !== s.avatar.voiceId ||
            deviceEdit !== edit || current.input !== input || current.output !== output || current.camera !== camera) {
          return error("狀態或裝置已變更，已取消自檢");
        }
        const selected = d.stage.selected || {};
        if (selected.input === input && (selected.output || "") === output) {
          clearTimeout(timer);
          await control({ action: "sound-check" });
          return;
        }
        if ((selected.input || "") !== (previous.input || "") || (selected.output || "") !== (previous.output || "")) {
          return error("主投影裝置已變更，已取消自檢");
        }
        await race(sleep(100));
        if (tick % 5 === 0) await race(refresh());
      }
    } catch (err) {
      error(err.message || "未能套用裝置或執行自檢");
    } finally {
      clearTimeout(timer);
      clearTimeout(sleepTimer);
      guideBusy = false;
      renderGuide(state());
    }
  }

  function runGuide(btn) {
    const s = state();
    const draft = deviceDraft();
    const guide = liveVoiceGuide(s, draft);
    // Never reinterpret a setup click as a takeover after a state update.
    const action = guideGuard.consume(guide.action, btn.dataset.guideAction, guideBusy || guide.disabled);
    if (!action) return renderGuide(s);
    if (action === "apply-and-check") return applyAndCheck(s, draft);
    if (action === "refresh-devices") {
      const setup = $("mc-setup");
      if (setup.open) setup.scrollIntoView({ block: "nearest", behavior: "smooth" });
      else {
        guideOpening = true;
        setup.open = true;
      }
    }
    return apply({ action });
  }

  async function apply(cmd) {
    const s = state();
    if (!s) return;
    const r = s.round;
    const p = s.director.progress;
    const { action } = cmd;
    if (!cueAllowed(s, cmd)) return;
    if (action === "panic-hide") {
      const result = control(cmd);
      try { preview.stop("stopped"); } catch {}
      return result;
    }
    if (action === "speak-preset") return speak({ presetId: cmd.presetId });
    if (action === "set-draw-key-lock") return control({ action, locked: !s.drawKeyLocked });
    if (action === "draw") {
      if (s.drawKeyLocked || !s.director.stage.connected || blocked() || rounds.busy || Date.now() - lastPress < 600) return;
      lastPress = Date.now();
      const job = rounds.draw(s);
      render();
      await job;
      return refresh();
    }
    if (action === "redisplay") {
      if (!r) return;
      const confirmed = typeof confirm === "function"
        ? await confirm({
            kind: "redisplay",
            title: "確認重顯本輪結果",
            message: "只重顯已保存結果，不會重抽或重播主持。確定重顯本輪？",
            confirmLabel: "確認重顯",
            variant: "primary"
          })
        : false;
      if (!confirmed) return;
      const latest = state();
      if (!latest?.round || latest.round.roundId !== r.roundId || latest.round.status === "completed") {
        return refresh();
      }
      await rounds.redisplay(latest, true);
      return refresh();
    }
    if (action === "repair") {
      const result = await request("/api/admin/audit/repair", { method: "POST", body: "{}" });
      if (!result.data?.ok) error(result.data?.error || "未能重建稽核檔");
      return refresh();
    }
    if (action === "dismiss") {
      if (!r || !r.revealedAt) return;
      cmd.roundId = r.roundId;
      cmd.attempt = r.attempt;
    }
    if (action === "read-from") {
      const index = readPosition(s, p);
      if (index === null) return render(s);
      cmd.index = index;
    }
    if (action === "restore") cmd.panicRevision = s.director.panicRevision;
    if (action === "cancel-role") cmd.expectedRoleId = s.director.pendingRoleId ?? null;
    if (["return", "set-mode", "takeover"].includes(action)) {
      cmd.expectedPlaybackRevision = s.director.playbackRevision ?? null;
    }
    if (action === "takeover" || (action === "set-mode" && cmd.mode === "live")) {
      cmd.expectedLive = s.director.live;
    }
    if (["skip", "resume", "retry", "read-from"].includes(action)) {
      cmd.expectedPlaybackRevision = s.director.playbackRevision ?? null;
      cmd.expectedFailure = s.director.failed?.id || null;
      cmd.expectedPosition = p?.next ?? null;
      cmd.revision = p?.revision ?? null;
    }
    if (action === "set-preset") {
      return control({
        action: "set-preset",
        voiceId: cmd.voiceId ?? effectiveRole(s.director, s.avatar, choices).voiceId,
        personality: cmd.personality,
        emotion: cmd.emotion
      });
    }
    if (action === "toggle-sfx-mute") {
      return control({ action: "set-sfx", sfxMuted: !s.director.sfxMuted });
    }
    if (action === "apply-trim-suggestion") {
      const stage = s.director.stage, voiceId = s.avatar.voiceId;
      const applied = stage.voiceTrim?.[voiceId] ?? 0;
      const trimDb = Number(cmd.trimDb);
      const key = trimSuggestionKey({ voiceId, stage });
      if (!key || readTrimSuggestions()[key] !== trimDb) return render(s);
      if (!isValidTrimDb(trimDb) || trimSignature !== JSON.stringify([voiceId, stage.trimRevision, applied])) return render(s);
      return control({ action: "set-live-trim", voiceId, trimRevision: stage.trimRevision, trimDb });
    }
    if (action === "set-live-trim") {
      const stage = s.director.stage, voiceId = s.avatar.voiceId;
      const applied = stage.voiceTrim?.[voiceId] ?? 0;
      if (trimSignature !== JSON.stringify([voiceId, stage.trimRevision, applied])) return render(s);
      Object.assign(cmd, { voiceId, trimRevision: stage.trimRevision, trimDb: Number($("mc-trim").value) });
    }
    if (action === "set-devices") {
      for (const id of ["input", "output", "camera"]) cmd[id] = $("mc-" + id).value;
    }
    return control(cmd);
  }

  root.addEventListener("click", event => {
    const btn = event.target.closest("[data-direct]");
    if (!btn || btn.disabled) return;
    if (btn.dataset.direct === "toggle-camera-preview") {
      return previewStatus.enabled ? preview.stop() : preview.start();
    }
    if (btn.dataset.direct === "live-guide-action") return void runGuide(btn);
    const cmd = { action: btn.dataset.direct };
    if (btn.dataset.mode) cmd.mode = btn.dataset.mode;
    if (btn.dataset.personality) cmd.personality = btn.dataset.personality;
    if (btn.dataset.emotion) cmd.emotion = btn.dataset.emotion;
    if (btn.dataset.trimDb !== undefined) cmd.trimDb = btn.dataset.trimDb;
    void apply(cmd);
  });
  root.addEventListener("input", event => {
    if (event.target?.id === "mc-sfx-volume") {
      const pct = Number(event.target.value);
      if (Number.isFinite(pct)) text("mc-sfx-volume-label", `${Math.round(pct)}%`);
    }
  });
  root.addEventListener("change", event => {
    const { id, value } = event.target;
    if (id === "mc-aec-ns") {
      void apply({ action: "set-aec-ns", aecNs: Boolean(event.target.checked) });
      return;
    }
    if (id === "mc-sfx-volume") {
      const pct = Number(value);
      if (Number.isFinite(pct)) void apply({ action: "set-sfx", sfxVolume: Math.max(0, Math.min(1, pct / 100)) });
      return;
    }
    if (["mc-input", "mc-output", "mc-camera"].includes(id)) deviceEdit++;
    if (["mc-trim","mc-input","mc-output","mc-position"].includes(id)) return render();
    if (!value) return;
    if (id === "aimc-voice-select") void choose(id, value, { action: "set-voice", voiceId: value });
    if (id === "mc-personality") void choose(id, value, { action: "set-role", personality: value });
    if (id === "mc-emotion") void choose(id, value, { action: "set-emotion", emotion: value });
  });
  document.addEventListener("keydown", event => {
    const cmd = mcShortcut(event);
    if (!cmd || (blocked() && cmd.action !== "panic-hide")) return;
    event.preventDefault();
    const choice = cmd.mode ? `[data-mode="${cmd.mode}"]` : "";
    const btn = root.querySelector(`[data-direct="${cmd.action}"]` + choice);
    if (!btn?.disabled) void apply(cmd);
  });
  return { render, transport };
}
