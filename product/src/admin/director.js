import "./director.css";
import { classifyTrackingRegions, createCameraPreviewController } from "./cameraPreview";
const {
  effectiveRole, formatPackInfo, formatTrackingCues, monitorSession,
  QUICK_PRESETS, installedRoles, selectInstalledRole, presetAvailable,
  cameraNotice, stageWarningNotice, roleNotice, roundNotice, editingField, roleChoices
} = require("./directorStatus.cjs");
const { MODES, mcShortcut, cueAllowed } = require("../lottery/mcKeys.cjs");
const { createRoundClient } = require("../lottery/roundClient.cjs");

const $ = id => document.getElementById(id);
const text = (id, label) => {
  const elem = $(id);
  if (elem && elem.textContent !== label) elem.textContent = label;
};
const display = (id, visible) => { if ($(id)) $(id).hidden = !visible; };
const format = n => Number.isFinite(n) ? String(Math.round(n * 10) / 10) : "—";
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
      <span id="mc-unlock"></span>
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
      <section class="mc-recorded-clips" id="mc-recorded-clips" aria-labelledby="mc-recorded-clips-title">
        <div class="mc-recorded-heading">
          <h3 id="mc-recorded-clips-title">自訂預錄聲音（手動觸發）</h3>
          <button type="button" class="btn btn-secondary btn-sm" id="mc-recorded-rescan">重新掃描</button>
        </div>
        <div class="mc-recorded-upload">
          <label for="mc-recorded-file">音檔（上限 20 MB、120 秒）</label>
          <input id="mc-recorded-file" type="file" accept=".wav,.mp3,.ogg,audio/wav,audio/mpeg,audio/ogg">
          <input id="mc-recorded-label" type="text" maxlength="80" placeholder="顯示名稱（可留空）" aria-label="預錄聲音顯示名稱">
          <button type="button" class="btn btn-primary btn-sm" id="mc-recorded-upload">上傳</button>
        </div>
        <div id="mc-recorded-status" role="status" aria-live="polite"></div>
        <div id="mc-recorded-list"></div>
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
            <div id="mc-camera-cues" role="status" aria-atomic="true">
              <span id="mc-gesture">手勢：待命</span><span id="mc-face-cue">臉部：常態</span>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="mc-camera-preview-mode"
              data-direct="toggle-preview-mode" aria-pressed="false" disabled>切換原鏡頭畫面</button>
          </div>
          <div class="mc-mocap-toggles">
            <label><input type="checkbox" id="mc-auto-gesture-swap" checked>自動手勢／表情聯動</label>
            <label><input type="checkbox" id="mc-mic-locked">右手握麥鎖定（純視覺姿勢）</label>
          </div>
          <details class="mc-cheat-sheet" id="mc-cheat-sheet">
            <summary>真人手勢與表情聯動對照表</summary>
            <p>預設純黑骨架。架機才切原畫面，調好立即返回。收合、退出鏡頭模式、斷線或急停會重設為純黑骨架。</p>
            <p>面捕跟隨頭、眼眉及嘴型，上半身加軀幹和雙臂，全身再加重心和雙腳。關閉聯動仍會連續跟隨，停用離散手勢與彩蛋。切換聯動不會開啟或重啟鏡頭。</p>
            <table>
              <caption>上半身／全身 · 穩定保持約 0.28s，須有連續新鮮觀測。雙手合體優先，比耶優先於舉拳。</caption>
              <thead><tr><th>手勢</th><th>動作要領</th><th>角色反應</th></tr></thead>
              <tbody>
                <tr><th>🍙 雙手三角飯糰</th><td>胸前指尖碰頂，拇指平接</td><td>三角手、星芒眼，嘴型自由。鎖麥時停用</td></tr>
                <tr><th>🫶 雙手空心大比心</th><td>指尖拱起，拇指向下相接</td><td>愛心眼、飄浮愛心音符。鎖麥改左手比心</td></tr>
                <tr><th>🫰 單手手指比心</th><td>拇指食指交叉，其餘收攏</td><td>左手比心、愛心眼</td></tr>
                <tr><th>👍👍 雙手比讚</th><td>雙拇指豎起</td><td>雙手比讚、笑眼臉紅</td></tr>
                <tr><th>👍 單手比讚</th><td>單側豎拇指</td><td>同側比讚、笑眼臉紅</td></tr>
                <tr><th>✌️✌️ 雙手比耶</th><td>雙手剪刀 V 字</td><td>雙臂應援、星芒眼</td></tr>
                <tr><th>✌️ 單手比耶</th><td>單手剪刀 V 字</td><td>同側舉手、單眼 Wink</td></tr>
                <tr><th>👋👋 雙手擺手</th><td>雙掌張開過肩或揮動</td><td>雙手揮動、笑眼</td></tr>
                <tr><th>👋 單手擺手</th><td>單掌張開過肩或揮動</td><td>同側擺手、自然表情</td></tr>
                <tr><th>🙌 雙手歡呼</th><td>雙拳高舉過肩</td><td>雙臂歡呼、星芒眼</td></tr>
                <tr><th>✊ 單手舉拳</th><td>單拳高舉過肩</td><td>同側應援、自然表情</td></tr>
                <tr><th>😌 雙手放下</th><td>垂至肩下或新鮮觀測連續無手超過 1.2s</td><td>回待機，釋放手勢表情和愛心，還原合體時暫藏的道具</td></tr>
              </tbody>
            </table>
            <p>鎖麥只固定右手握麥，左手照常，放下後右手仍握麥。絕不收音或變聲。</p>
            <table>
              <caption>六種臉部表情適用所有鏡頭模式，放鬆後淡出。身體彩蛋限指定模式。</caption>
              <thead><tr><th>表情／動作</th><th>最短保持</th><th>角色反應</th></tr></thead>
              <tbody>
                <tr><th>😱 睜大眼、張大 O 嘴</th><td>0.25s</td><td>大白眼、禮帽彈飛，放鬆約 0.45s 復原</td></tr>
                <tr><th>✨ 挑眉睜眼，無大 O 嘴</th><td>0.30s</td><td>星芒眼</td></tr>
                <tr><th>😄 嘴角大幅上揚</th><td>0.28s</td><td>笑眼、臉紅、星光</td></tr>
                <tr><th>😉 單眼閉緊，另一眼張開</th><td>0.28s</td><td>單側 Wink 和臉紅，另一眼可疊加特效</td></tr>
                <tr><th>😗 鼓腮或閉嘴嘟唇</th><td>0.32s</td><td>嘟嘴、鼓腮臉紅</td></tr>
                <tr><th>😢 深皺眉、嘴角下撇</th><td>0.38s</td><td>瀑布淚、波浪嘴</td></tr>
                <tr><th>🎩 上半身／全身前傾超過 6°</th><td>0.25s</td><td>鞠躬脫帽，回正戴回</td></tr>
                <tr><th>🦘 全身原地跳躍</th><td>快速向上</td><td>禮帽彈起，落地回落</td></tr>
              </tbody>
            </table>
            <p>導播手動操作的通道各有約 3 秒保護，其餘繼續跟隨。預錄語音及唸名全程接管嘴型（包括句間靜默），結束才恢復。唸名期間鎖定手動動作及道具。</p>
          </details>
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
      <summary>音訊輸出、鏡頭與演出監測 <span id="mc-perf"></span></summary>
      <div class="mc-setup-body">
        <div class="mc-routes">
          <label>MC 聲音輸出<select id="mc-output" class="inline-select"></select></label>
          <label>Studio 鏡頭<select id="mc-camera" class="inline-select"></select></label>
        </div>
        <div class="mc-actions">
          ${action("refresh-devices", "重新整理裝置")}
          ${action("set-devices", "套用裝置", "", "primary")}
          ${action("preload-tracking", "預載追蹤模型")}
          <button type="button" class="btn btn-secondary btn-sm" id="mc-camera-open" data-preview-action="open"
            aria-controls="mc-camera-monitor" disabled>開啟鏡頭預覽</button>
          ${action("calibrate", "校正姿勢")}
          ${action("reconnect-camera", "重連鏡頭")}
          ${action("stop-camera", "關閉鏡頭")}
          ${action("retry-rig", "重試角色")}
        </div>
        <p id="mc-device-report" class="cell-sub"></p>
        <div class="mc-telemetry">
          <div><b>投影畫面</b><span id="mc-stage-fps"></span></div>
          <div><b>角色畫面</b><span id="mc-actor-fps"></span></div>
          <div><b>追蹤模型</b><span id="mc-preload"></span></div>
          <div><b>鏡頭追蹤</b><span id="mc-tracking"></span></div>
        </div>
        <p class="cell-sub">在主投影按一下啟用聲音。鏡頭需手動啟動，追蹤異常只會警告。數據為軟件量測。</p>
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

function setupRecordedClips({ state, request, refresh, confirm }) {
  const endpoint = "/api/recorded-clips";
  const list = $("mc-recorded-list");
  const file = $("mc-recorded-file");
  const label = $("mc-recorded-label");
  const status = message => text("mc-recorded-status", message);
  let signature, disabled;

  function row(clip) {
    const container = document.createElement("div");
    const play = document.createElement("button");
    play.type = "button";
    play.className = "btn btn-secondary btn-sm";
    play.dataset.recordedPlay = clip.id;
    play.textContent = "播放　" + clip.label + "　" + (clip.durationMs / 1000).toFixed(1) + "s";
    const badge = document.createElement("small");
    badge.textContent = clip.ext.replace(/^\./, "").toUpperCase();
    play.append(badge);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn btn-secondary btn-sm";
    remove.dataset.recordedDelete = clip.id;
    remove.setAttribute("aria-label", "刪除 " + clip.label);
    remove.textContent = "刪除";
    container.append(play, remove);
    return container;
  }

  function render(s, clips = s.recordedClips || []) {
    const { director: d, avatar: a } = s;
    const locked = Boolean(!a.enabled || d.panicked || !d.stage.connected || a.suppressedByVideo ||
      s.videos?.active?.active || s.video?.active || a.slotOverride === "hidden" || ["audio", "video", "human"].includes(d.mode) ||
      d.pendingMode || d.failed?.kind === "name");
    const key = JSON.stringify(clips.map(c => [c.id, c.label, c.durationMs, c.ext]));
    if (key !== signature) {
      const focus = list.contains(document.activeElement) ? document.activeElement.dataset : null;
      list.replaceChildren(...clips.map(row));
      if (!clips.length) list.textContent = "尚未加入預錄聲音";
      signature = key;
      disabled = undefined;
      if (focus) {
        const field = focus.recordedPlay ? "recordedPlay" : "recordedDelete";
        Array.from(list.querySelectorAll("button")).find(b => b.dataset[field] === focus[field])?.focus();
      }
    }
    if (disabled !== locked) {
      list.querySelectorAll("[data-recorded-play]").forEach(b => { b.disabled = locked; });
      disabled = locked;
    }
  }

  $("mc-recorded-clips").addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    const { recordedPlay, recordedDelete } = button.dataset;
    const upload = button.id === "mc-recorded-upload";
    let url = endpoint, options, success;
    if (button.id === "mc-recorded-rescan") {
      options = { method: "GET" };
      success = "已重新掃描";
    } else if (upload) {
      const audio = file.files[0];
      if (!audio) return status("請先選擇 WAV、MP3 或 OGG 音檔");
      const headers = { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(audio.name) };
      if (label.value.trim()) headers["X-Clip-Label"] = encodeURIComponent(label.value.trim());
      options = { method: "POST", headers, body: audio, timeoutMs: 60000 };
      success = "預錄聲音已上傳";
      status("正在上傳及驗證音檔…");
    } else if (recordedPlay) {
      url = "/api/admin/avatar/control";
      options = { method: "POST", body: JSON.stringify({
        action: "play-recorded-clip", clipId: recordedPlay, expectedPlaybackRevision: state().director.playbackRevision
      }) };
      success = "已送出播放指令";
    } else if (recordedDelete) {
      if (!await confirm({ title: "確認刪除預錄聲音", message: button.getAttribute("aria-label") + "？",
        confirmLabel: "確認刪除", variant: "danger" })) return;
      url += "/" + encodeURIComponent(recordedDelete);
      options = { method: "DELETE" };
      success = "已刪除預錄聲音";
    } else return;
    if (upload) button.disabled = file.disabled = label.disabled = true;
    try {
      const result = await request(url, options);
      const { data } = result;
      if (recordedDelete && result.status === 409) {
        return status("此預錄聲音正在播放、排隊或等候重試，請先停聲或略過失敗插播再刪除");
      }
      if (!result.httpOk || !data?.ok) return status(data?.error || result.networkError || "操作失敗，請重試");
      if (upload) file.value = label.value = "";
      if (data.clips && state()?.director) render(state(), data.clips);
      status(data.waiting ? "已排隊，等候插播" : success);
      await refresh();
    } finally {
      if (upload) button.disabled = file.disabled = label.disabled = false;
    }
  });
  return render;
}

export function setupDirector({ root, state, request, refresh, error, control, speak, blocked, confirm }) {
  mount(root);
  const renderRecordedClips = setupRecordedClips({ state, request, refresh, confirm });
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
  const monitor = monitorSession();
  const previewModeButton = $("mc-camera-preview-mode");
  const swap = $("mc-auto-gesture-swap");
  const lockMic = $("mc-mic-locked");
  const previewToggle = $("mc-camera-preview-toggle");
  const previewOpen = $("mc-camera-open");
  const preview = createCameraPreviewController({
    canvas: $("mc-camera-canvas"),
    onStatus(status) {
      previewStatus = status;
      monitor.status(status);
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
    const active = !!d?.stage.cameraActive;
    const video = previewStatus.previewMode === "video";
    previewModeButton.disabled = !enabled || !active || !d?.stage.connected || !!d.panicked;
    previewModeButton.setAttribute("aria-pressed", String(video));
    text("mc-camera-preview-mode", video ? "返回純黑骨架" : "切換原鏡頭畫面");
    const { gesture, face } = formatTrackingCues(enabled ? d?.stage : null, tracking);
    text("mc-gesture", "手勢：" + (gesture || "待命"));
    text("mc-face-cue", "臉部：" + (face || "常態"));
    $("mc-gesture").dataset.active = String(!!gesture);
    $("mc-face-cue").dataset.active = String(!!face);
    if (!enabled) return;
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
  function openMonitor() {
    monitor.open();
    preview.start();
  }
  previewOpen.addEventListener("click", () => {
    openMonitor();
    if (previewStatus.enabled) {
      previewToggle.focus({ preventScroll: true });
      $("mc-camera-monitor").scrollIntoView({ block: "nearest" });
    }
  });
  window.addEventListener("pagehide", () => preview.stop("pagehide"));

  $("mc-setup").addEventListener("toggle", event => {
    if (event.currentTarget.open) event.currentTarget.scrollIntoView({ block: "nearest", behavior: "instant" });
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
  let deviceSignature = "";
  let previousDevices = "";
  let lastPress = 0;
  function render(s = state()) {
    if (!s?.director) {
      preview.stop("stopped");
      return;
    }
    const { director: d, avatar: a } = s;
    const { stage: st, pack = {}, progress: p, pendingRole: pending } = d;
    const camera = ["face", "upper", "full"].includes(d.mode);
    const noSound = ["video", "human"].includes(d.mode);
    const disabled = !a.enabled;
    const panic = disabled || d.panicked;
    renderRecordedClips(s);
    preview.syncContext({ cameraActive: camera && !!st.cameraActive, panic, connected: st.connected });
    const transition = monitor.sync(camera, st.connected, panic);
    if (transition === "close") preview.stop("closed");
    if (transition === "open") preview.start();
    swap.checked = d.autoGestureSwap !== false;
    lockMic.checked = d.micLocked === true;
    swap.disabled = lockMic.disabled = panic || !!d.studioDisabled;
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
      ? "離線時只播放已核對的本機音庫稿件。"
      : "輸入已備妥音檔的台詞。未有對應音檔時留在本機。");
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
      devicesBlocked ? "音訊輸出及鏡頭已鎖定。試用裝置請加 -EnableDevices 重開" : "按需要手動啟用裝置"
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
    const busy = Boolean(d.active);
    const active = Boolean(st.connected && a.enabled && !a.suppressedByVideo);
    const held = !!p?.needsReview;
    document.querySelectorAll('[data-action="avatar-cmd"][data-cmd="set-expression"], [data-facial-channel], #aimc-facial-reset').forEach(btn => {
      btn.disabled = !cueAllowed(s, {action: "set-expression"});
      btn.title = d.active?.kind === "name" ? "讀名期間維持原有姿勢" : "";
    });
    const progress = p && p.next < p.total;
    const status = phaseLabel(s);
    const bus = $("mc-controls").querySelector(".mc-bus");
    bus.dataset.state = disabled ? "panic" : "ready";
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
      pack.error, pack.pendingRefresh && "待環節完成後核對新音庫",
      roleNotice(d, a), d.mode === "audio" && !a.cacheCoverage?.verified && "核音備援未齊，缺檔時會停聲",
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
    text("mc-speech", d.active?.kind === "recorded" ? "自訂預錄聲音" :
      d.failed?.kind === "recorded" ? "自訂預錄聲音 · 待處理" : d.active?.text || d.failed?.text ||
      (progress ? "下一句　" + p.titles[p.next] : p ? "本頁完結" : "等候下一句"));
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
        ["output", "audiooutput", ["", "系統預設輸出"]],
        ["camera", "videoinput", ["", "預設鏡頭"]]
      ]) {
        const el = "mc-" + id;
        const rows = [first,
          ...byKind(kind).map((v, i) => [v.id, v.label || "裝置 " + (i + 1)])];
        const old = deviceSignature === fingerprint ? $(el).value : selected[id];
        setOptions(el, rows, rows.some(([key]) => key === old) ? old : "");
      }
      deviceSignature = fingerprint;
      previousDevices = devices;
    }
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
    text("mc-device-report", `輸出　${st.output || "系統預設"}　·　改鏡頭後請按重連`);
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
      redisplay: !!opened && !rounds.busy && !!st.connected && !d.pendingMode,
      repair: !!s.auditPending,
      "set-mode": !disabled, "set-preset": !disabled, "toggle-sfx-mute": !disabled,
      "toggle-camera-preview": !previewOpen.disabled,
      "toggle-preview-mode": previewStatus.enabled && st.cameraActive && !previewOpen.disabled,
      "stop-camera": !!st.connected && camera,
      "preload-tracking": active && !busy && !camera && !d.noRig && st.rigReady && !st.cameraActive &&
        !s.videos?.active?.active && !d.studioDisabled && st.trackerPreload !== "loading",
      calibrate: !!st.cameraActive && camera, "reconnect-camera": camera && active && !d.studioDisabled,
      "refresh-pack": !busy && !d.segment, "retry-rig": active && !d.noRig && !d.studioDisabled,
      "refresh-devices": active && !busy, "set-devices": active && !busy,
      pause: active && !noSound, resume: active && !busy && !noSound && !held && (progress || d.paused),
      "read-from": active && !busy && !noSound && readPosition(s, p) !== null,
      skip: active && !busy && !noSound && !held && canSkip,
      retry: active && !busy && !noSound && !held && !!d.failed
    };
    root.querySelectorAll("[data-direct]").forEach(btn => {
      const id = btn.dataset.direct;
      if (id === "set-mode") btn.setAttribute("aria-pressed", String(d.mode === btn.dataset.mode));
      let presetBlocked = false;
      if (id === "set-preset") {
        const p = { personality: btn.dataset.personality, emotion: btn.dataset.emotion };
        const covered = presetAvailable(d, targetVoice, p);
        presetBlocked = !covered;
        btn.setAttribute("aria-pressed", String(targetPersonality === p.personality && targetEmotion === p.emotion));
        btn.title = covered ? `${mood(d.personalities, p.personality)} · ${mood(d.emotions, p.emotion)}` : "目前音庫未安裝此聲線的預設組合";
      }
      const needsDevice = ["refresh-devices", "set-devices", "calibrate", "reconnect-camera", "preload-tracking"].includes(id) ||
        (id === "set-mode" && ["face", "upper", "full"].includes(btn.dataset.mode));
      btn.disabled = !allowed[id] || presetBlocked || (devicesBlocked && needsDevice) || (id === "set-mode" &&
        d.studioDisabled && ["face", "upper", "full"].includes(btn.dataset.mode));
    });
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
    if (action === "set-mode") {
      cmd.expectedPlaybackRevision = s.director.playbackRevision ?? null;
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
    if (action === "set-devices") {
      for (const id of ["output", "camera"]) cmd[id] = $("mc-" + id).value;
    }
    return control(cmd);
  }

  root.addEventListener("click", event => {
    const btn = event.target.closest("[data-direct]");
    if (!btn || btn.disabled) return;
    if (btn.dataset.direct === "toggle-camera-preview") {
      if (!previewStatus.enabled) return openMonitor();
      return preview.stop("closed");
    }
    if (btn.dataset.direct === "toggle-preview-mode") {
      return preview.setPreviewMode(preview.getPreviewMode() === "video" ? "skeleton" : "video");
    }
    const cmd = { action: btn.dataset.direct };
    if (btn.dataset.mode) cmd.mode = btn.dataset.mode;
    if (btn.dataset.personality) cmd.personality = btn.dataset.personality;
    if (btn.dataset.emotion) cmd.emotion = btn.dataset.emotion;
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
    if (event.target === swap || event.target === lockMic) {
      void apply({ action: "set-mocap-config", autoGestureSwap: swap.checked, micLocked: lockMic.checked })
        .finally(() => render());
      return;
    }
    if (id === "mc-sfx-volume") {
      const pct = Number(value);
      if (Number.isFinite(pct)) void apply({ action: "set-sfx", sfxVolume: Math.max(0, Math.min(1, pct / 100)) });
      return;
    }
    if (id === "mc-position") return render();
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
  return { render, transport, disconnect: () => preview.stop("stopped") };
}
