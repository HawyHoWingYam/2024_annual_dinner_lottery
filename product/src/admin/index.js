import "./index.css";
import { setupDirector } from "./director";
const { roundNotice, showContext } = require("./directorStatus.cjs");
const { SPEECH_KEYS, REACTIONS } = require("../lottery/mcKeys.cjs");
const { isOlderStageState } = require("../lottery/stageStateMachine.cjs");
const { buildPlaylistSavePayload, reconcilePlaylistSaveFailure } = require("../lottery/stageClientSeams.cjs");
let director;

const POLL_INTERVAL_DISCONNECTED_MS = 2000;
const POLL_INTERVAL_SSE_OPEN_MS = 4500;

const DESK_VIEWS = [
  { id: "all", label: "全覽", sections: ["dashboard", "awards", "aimc", "videos", "prizes", "records", "csv-manager"] },
  { id: "show", label: "抽頒獎台", sections: ["awards", "prizes", "videos"] },
  { id: "mc", label: "MC 導演台", sections: ["aimc", "videos"] },
  { id: "audit", label: "數據與審計", sections: ["dashboard", "records", "csv-manager"] }
];
const DESK_VIEW_MAP = new Map(DESK_VIEWS.map(v => [v.id, v]));

const CSV_DATASETS = [
  {
    kind: "participants",
    title: "參加者名單",
    filename: "participants.csv",
    columns: "ticket_no, participant_id, name, department, group, role, eligible",
    blockedWhenHistory: true,
    description: "包含每位參加者的抽獎券號、部門、群組、身分與抽獎資格。"
  },
  {
    kind: "prizes",
    title: "獎項設定",
    filename: "prizes.csv",
    columns: "prize_id, label, item_name, sub_items, tier, count, draw_count",
    blockedWhenHistory: false,
    description:
      "由最末列至第一列依序開抽；item_name 為 A（頂部大標題），sub_items 為 B（飯糰下方個別獎品，支援「品名:數量|品名:數量」、單一品名或留空隱藏 B 框）。已開獎後仍可安全微調尚未開抽獎項的名稱、細項獎品或標籤。"
  },
  {
    kind: "pool_quotas",
    title: "組別配額",
    filename: "pool_quotas.csv",
    columns: "pool, group, role, winner_quota, allowed_tiers",
    blockedWhenHistory: true,
    description: "定義 7 個參加者組別的中獎人數上限與可參與的內部資格層級。"
  },
  {
    kind: "awards",
    title: "固定頒獎名單",
    filename: "awards.csv",
    columns: "section_id, section_title, subtitle, name, department, note, per_page, video_file",
    blockedWhenHistory: false,
    independentFromLottery: true,
    description: "長期服務獎、表現獎等固定得獎名單；完全獨立於抽獎池與配額，活動期間隨時可熱更新。per_page 填 1 可做單人特寫，video_file 可選填關聯唸名影片。"
  }
];

const CSV_DATASET_MAP = new Map(CSV_DATASETS.map(item => [item.kind, item]));

const ui = {
  state: null,
  lastRenderedVersion: null,
  lastRenderedShowSeq: null,
  lastRenderedContentSeq: null,
  lastSyncAt: null,
  connectionError: null,
  isMutating: false,
  pollTimer: null,
  eventSource: null,
  tornDown: false,
  lastSyncAnnounceKey: null,
  clearPresentedSubmitting: false,
  voidPreviousFocus: null,
  isSeeking: false,
  uploadingVideos: false,
  uploadProgressText: "",
  prizeFilter: "all",
  recordFilter: "all",
  recordQuery: "",
  deskView: "all",
  voidModalRecord: null,
  voidSubmitting: false,
  confirmModal: null,
  lastAlertKey: null,
  lastMirrorKey: null,
  sectionKeys: {},
  csvPreview: null
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatClock(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "--:--:--";
  return date.toLocaleTimeString("zh-Hant", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

function formatIsoTime(iso) {
  if (!iso) return { short: "—", full: "" };
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return { short: String(iso), full: String(iso) };
  }
  const short = formatClock(date);
  const full = date.toLocaleString("zh-Hant", { hour12: false });
  return { short, full };
}

function clampPercent(numerator, denominator) {
  if (!denominator || denominator <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((numerator / denominator) * 100)));
}

function formatTierBadge(tier) {
  const safe = escapeHtml(tier || "—");
  const lower = String(tier || "").toLowerCase();
  const cls =
    lower === "small"
      ? "tier-small"
      : lower === "medium"
        ? "tier-medium"
        : lower === "large"
          ? "tier-large"
          : lower === "grand"
            ? "tier-grand"
            : "tier-small";
  return `<span class="tier-badge ${cls}">${safe}</span>`;
}

function formatHealthStatusBadge(status) {
  const upper = String(status || "").toUpperCase();
  if (upper === "OK") return `<span class="badge badge-ok">OK</span>`;
  if (upper === "WARN") return `<span class="badge badge-warn">WARN</span>`;
  if (upper === "ERROR") return `<span class="badge badge-error">ERROR</span>`;
  return `<span class="badge badge-neutral">${escapeHtml(upper || "INFO")}</span>`;
}

function formatPrizeStatusBadge(prize) {
  if (prize.status === "completed") {
    return `<span class="badge badge-ok">已完成</span>`;
  }
  if (prize.status === "needs_redraw") {
    return `<span class="badge badge-warn">待補抽 ${escapeHtml(prize.remaining)} 名</span>`;
  }
  if (prize.status === "in_progress") {
    return `<span class="badge badge-teal">進行中（餘 ${escapeHtml(prize.remaining)}）</span>`;
  }
  return `<span class="badge badge-neutral">未抽</span>`;
}

function getPrizeDisplayLabel(prize) {
  if (!prize) return "";
  const label = String(prize.label || "").trim();
  if (label) return label;
  return prize.orderNumber ? `第 ${prize.orderNumber} 輪` : prize.prizeId || "";
}

function formatPrizeSubItemsSummary(prize) {
  if (!prize) return { hasSubItems: false, text: "（不顯示 B 框）", title: "" };

  const raw = String(prize.subItemsRaw ?? prize.sub_items ?? "").trim();
  if (raw) {
    const pretty = raw
      .split("|")
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => part.replace(/:(\d+)$/, " ×$1"))
      .join(" · ");
    if (pretty) {
      return { hasSubItems: true, text: pretty, title: raw };
    }
  }

  const list = Array.isArray(prize.subItems) ? prize.subItems : [];
  if (list.length > 0) {
    if (typeof list[0] === "string") {
      const counts = new Map();
      for (const item of list) {
        const name = String(item || "").trim();
        if (!name) continue;
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      if (counts.size > 0) {
        const entries = [...counts.entries()];
        const text =
          entries.length === 1 && entries[0][1] === prize.count
            ? entries[0][0]
            : entries.map(([name, qty]) => `${name} ×${qty}`).join(" · ");
        const title = entries.map(([name, qty]) => `${name}:${qty}`).join("|");
        return { hasSubItems: true, text, title };
      }
    } else if (typeof list[0] === "object" && list[0] !== null) {
      const entries = list
        .map(entry => ({
          name: String(entry.name || entry.item || entry.subItem || "").trim(),
          qty: Number(entry.count ?? entry.qty ?? 1)
        }))
        .filter(e => e.name);
      if (entries.length > 0) {
        const text =
          entries.length === 1 && entries[0].qty === prize.count
            ? entries[0].name
            : entries.map(e => `${e.name} ×${e.qty}`).join(" · ");
        const title = entries.map(e => `${e.name}:${e.qty}`).join("|");
        return { hasSubItems: true, text, title };
      }
    }
  }

  return { hasSubItems: false, text: "（不顯示 B 框）", title: "" };
}

const PREVIEW_HEADER_FALLBACKS = {
  ticket_no: "ticketNo",
  participant_id: "participantId",
  prize_id: "prizeId",
  item_name: "itemName",
  sub_items: "subItemsRaw",
  draw_count: "drawCount",
  winner_quota: "winnerQuota",
  allowed_tiers: "allowedTiers",
  section_id: "sectionId",
  section_title: "sectionTitle",
  per_page: "perPage",
  video_file: "videoFile"
};

function formatMediaTime(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num < 0) return "00:00";
  const total = Math.floor(num);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatFileSize(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "0 B";
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatCornerLabel(corner) {
  if (corner === "top-left") return "左上角";
  if (corner === "top-right") return "右上角";
  if (corner === "bottom-left") return "左下角";
  return "右下角";
}

function formatVideoStatusLabel(status, active) {
  if (!active || status === "stopped") return "未播放";
  if (status === "playing") return "播放中";
  if (status === "paused") return "已暫停";
  if (status === "ended-hold") return "播畢停末幀";
  return status || "待命";
}

function readPreviewCell(row, header, colIdx) {
  if (Array.isArray(row)) return row[colIdx] ?? "";
  if (!row || typeof row !== "object") return "";
  let val = row[header];
  if (val === undefined) {
    const fallbackKey = PREVIEW_HEADER_FALLBACKS[header];
    if (fallbackKey) val = row[fallbackKey];
  }
  if (Array.isArray(val)) return val.join("|");
  if (typeof val === "boolean") return val ? "Y" : "N";
  return val ?? "";
}

function getOrderedPrizes(state) {
  const prizes = Array.isArray(state?.stats?.prizes) ? state.stats.prizes : [];
  return [...prizes].sort((a, b) => (a.orderNumber ?? 0) - (b.orderNumber ?? 0));
}

function isFtPool(poolStat) {
  return Boolean(poolStat?.isFt || String(poolStat?.role || "").toUpperCase() === "FT");
}

function showToast(message, type = "info", durationMs = 4200) {
  const stack = document.getElementById("toast-stack");
  if (!stack) return;
  const toast = document.createElement("div");
  toast.className = `toast is-${type}`;
  toast.textContent = message;
  while (stack.children.length >= 6) stack.firstElementChild?.remove();
  stack.appendChild(toast);
  window.setTimeout(() => {
    toast.style.transition = "opacity 0.2s, transform 0.2s";
    toast.style.opacity = "0";
    toast.style.transform = "translateY(8px)";
    window.setTimeout(() => toast.remove(), 220);
  }, durationMs);
}

function formatAdminNetworkError(err) {
  if (err?.name === "AbortError") return "連線已中斷，請重試";
  if (err instanceof SyntaxError) return "伺服器回應格式異常";
  const msg = String(err?.message || "").trim();
  if (!msg || err instanceof TypeError || /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test(msg)) {
    return "無法連線至伺服器";
  }
  return msg;
}

async function apiRequest(url, options = {}) {
  const read = ["GET", "HEAD"].includes((options.method || "GET").toUpperCase());
  const { timeoutMs = read ? 8000 : 12000, signal, ...rest } = options;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal.reason);
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const fetchOptions = {
    cache: "no-store",
    ...rest,
    signal: controller.signal,
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  };

  try {
    const res = await fetch(url, fetchOptions);
    const contentType = res.headers.get("content-type") || "";
    let data = null;
    if (contentType.includes("application/json")) {
      data = await res.json();
    } else {
      const text = await res.text();
      try {
        data = JSON.parse(text);
      } catch (_err) {
        data = { rawText: text };
      }
    }
    return { httpOk: res.ok, status: res.status, data, networkError: null };
  } catch (err) {
    if (timedOut) {
      return { httpOk: false, status: 0, data: null, timedOut: true, networkError: "伺服器回應逾時，請核對狀態後重試" };
    }
    return {
      httpOk: false,
      status: 0,
      data: null,
      networkError: formatAdminNetworkError(err)
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forwardAbort);
  }
}

function renderHealthChecksTable(checks = []) {
  if (!Array.isArray(checks) || checks.length === 0) {
    return `<div class="empty-state">尚無健康檢查項目</div>`;
  }

  const rows = checks
    .map(check => {
      const status = String(check.status || "").toUpperCase();
      const rowClass =
        status === "ERROR" ? "is-error-row" : status === "WARN" ? "is-warn-row" : "";
      return `
        <tr class="${rowClass}">
          <td><span class="cell-main">${escapeHtml(check.label || check.key)}</span></td>
          <td class="mono">${escapeHtml(check.actual ?? "—")}</td>
          <td>${escapeHtml(check.expected ?? "—")}</td>
          <td>${formatHealthStatusBadge(status)}</td>
          <td>${escapeHtml(check.detail ?? "")}</td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>檢查項目</th>
            <th>實際值</th>
            <th>預期條件</th>
            <th>狀態</th>
            <th>說明</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function mountShell() {
  const root = document.getElementById("admin-app");
  if (!root) return;

  const csvCardsHtml = CSV_DATASETS.map(
    item => `
      <article class="csv-card" data-csv-card="${escapeHtml(item.kind)}">
        <div class="csv-card-head">
          <div>
            <h3 class="csv-card-title">${escapeHtml(item.title)}</h3>
            <div class="csv-filename mono">${escapeHtml(item.filename)}</div>
          </div>
          <span data-csv-lock="${escapeHtml(item.kind)}"></span>
        </div>
        <div class="csv-meta" data-csv-meta="${escapeHtml(item.kind)}">載入中…</div>
        <div class="csv-cols mono">${escapeHtml(item.columns)}</div>
        <div class="panel-subtitle">${escapeHtml(item.description)}</div>
        <div class="csv-actions">
          <a
            class="btn btn-secondary btn-sm"
            href="/api/admin/csv/template/${encodeURIComponent(item.kind)}"
            download="${escapeHtml(item.filename)}"
          >
            下載範本 CSV（UTF-8 BOM）
          </a>
          <label class="btn btn-primary btn-sm file-upload-label">
            <span>上傳並檢核 CSV</span>
            <input
              type="file"
              class="file-upload-input"
              accept=".csv,text/csv"
              data-csv-input="${escapeHtml(item.kind)}"
            />
          </label>
        </div>
      </article>
    `
  ).join("");

  root.innerHTML = `
    <header class="admin-header">
      <div class="admin-header-inner">
        <div class="brand-group">
          <div class="brand">
            <div class="brand-mark" aria-hidden="true">百</div>
            <div class="brand-text">
              <h1>百農社 抽獎控台</h1>
              <p>HYAKUNOUSHA ANNUAL DINNER ADMIN</p>
            </div>
          </div>
          <a class="stage-link" href="/" target="_blank" rel="noopener noreferrer"
             title="以獨立視窗開啟主投影，請保持可見。若被攔截，按住 Shift 再按連結。">
            開啟獨立投影 ↗
          </a>
        </div>

        <div class="header-controls">
          <span id="show-context" data-kind="unknown" role="status">場次待核對</span>
          <div id="sync-pill" class="sync-pill">
            <span class="sync-dot" aria-hidden="true"></span>
            <span id="sync-text">連線中…</span>
            <button
              type="button"
              id="btn-refresh"
              class="sync-refresh-btn"
              title="立即同步最新狀態"
              aria-label="立即同步最新狀態"
            >↻</button>
          </div>
          <span id="sync-live-status" class="sr-only" role="status" aria-live="polite" style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0"></span>
          <a class="btn btn-secondary btn-sm" href="/api/admin/export/csv" download>
            匯出稽核 CSV
          </a>
          <a class="btn btn-secondary btn-sm" href="/api/admin/export/xlsx" download>
            匯出稽核 Excel
          </a>
          <button type="button" id="btn-reset" class="btn btn-danger btn-sm">
            重置所有紀錄
          </button>
        </div>
      </div>
    </header>

    <main class="admin-shell">
      <div id="desk-view-switcher" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
        <div class="seg-group" role="group" aria-label="控台工作視圖切換">
          ${DESK_VIEWS.map(
            view => `<button type="button" class="seg-btn ${view.id === ui.deskView ? "is-active" : ""}" data-desk-view="${escapeHtml(view.id)}" aria-pressed="${view.id === ui.deskView ? "true" : "false"}">${escapeHtml(view.label)}</button>`
          ).join("")}
        </div>
        <span id="desk-view-hint" class="subpanel-meta">目前顯示：全覽（所有控台區塊）</span>
      </div>

      <nav id="section-nav" class="section-nav" aria-label="控台區塊導覽">
        <a class="nav-pill" href="#dashboard">
          即時配額儀表板
          <span id="nav-count-warnings" class="nav-count" hidden>0</span>
        </a>
        <a class="nav-pill" href="#awards">
          頒獎環節控管
          <span id="nav-count-awards" class="nav-count">0</span>
        </a>
        <a class="nav-pill" href="#aimc">
          AI MC 導播
          <span id="nav-count-aimc" class="nav-count">在線</span>
        </a>
        <a class="nav-pill" href="#videos">
          影片播控與清單
          <span id="nav-count-videos" class="nav-count">0</span>
        </a>
        <a class="nav-pill" href="#prizes">
          獎項輪次控管
          <span id="nav-count-prizes" class="nav-count">0</span>
        </a>
        <a class="nav-pill" href="#records">
          得獎與作廢稽核
          <span id="nav-count-records" class="nav-count">0</span>
        </a>
        <a class="nav-pill" href="#csv-manager">
          CSV 範本與上傳檢核
          <span id="nav-count-csv" class="nav-count" hidden>鎖定</span>
        </a>
      </nav>

      <div id="alert-stack" class="alert-stack" aria-live="polite"></div>

      <div id="initial-loading" class="loading-state">正在載入控台即時狀態…</div>

      <div id="admin-sections" hidden>
        <!-- Top Live Stage Overview Strip -->
        <section id="live-stage-banner" class="live-stage-banner" aria-label="大屏幕即時狀態總覽"></section>
        <section id="mirror-status-bar" aria-label="USB 鏡像同步狀態" hidden style="margin-bottom:14px;"></section>
        <div id="stage-audio-unlock-banner" class="alert-banner is-error" role="alert" hidden style="margin-bottom:14px;border-width:2px;">
          <div class="alert-body">
            <div class="alert-title" style="font-size:15px;">🔇 主投影音訊尚未解鎖</div>
            <div>主投影已連線但尚未收到點擊解鎖手勢，AI MC 及影片語音將被靜音。請立即在獨立主投影視窗空白處按一下啟用聲音。</div>
          </div>
        </div>
        <section id="mc-round" aria-label="開抽與揭曉"></section>

        <!-- Section 1: Live Dashboard -->
        <section id="dashboard" class="panel">
          <div class="panel-head">
            <div>
              <div class="panel-kicker">LIVE QUOTA &amp; FT SAFEGUARD</div>
              <h2 class="panel-title">即時配額與正職保留名額儀表板</h2>
              <p class="panel-subtitle">
                即時監控 7 個參加者組別中獎上限、正職（FT）Small+Medium 動態控管與 Large+Grand 保留名額。
              </p>
            </div>
            <div id="dashboard-health-badge"></div>
          </div>

          <div id="kpi-grid" class="kpi-grid"></div>

          <div class="subpanel-head">
            <h3 class="subpanel-title">參加者組別配額追蹤（7-Pool Quota）</h3>
            <div id="pools-meta" class="subpanel-meta"></div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>參加者組別</th>
                  <th>群組 / 身分</th>
                  <th>可抽資格層級</th>
                  <th class="num">總人數</th>
                  <th class="num">合資格人數</th>
                  <th>已中有效 / 組別配額</th>
                  <th class="num">作廢數</th>
                  <th class="num">剩餘可用人數</th>
                  <th>狀態</th>
                </tr>
              </thead>
              <tbody id="pools-table-body"></tbody>
            </table>
          </div>

          <details id="health-details" class="health-details" open>
            <summary class="health-summary">
              <span class="health-summary-left">
                <span class="health-chevron" aria-hidden="true">▶</span>
                <span>目前設定檔自動健康檢查表（IT Testing Check Table）</span>
              </span>
              <span id="health-summary-badges" class="subpanel-meta"></span>
            </summary>
            <div id="health-table-container" class="health-body"></div>
          </details>
        </section>

        <!-- Section 1.5: Award Ceremony Presentation Control -->
        <section id="awards" class="panel">
          <div class="panel-head">
            <div>
              <div class="panel-kicker">AWARD CEREMONY · FIXED LIST</div>
              <h2 class="panel-title">頒獎環節控管（無縫穿插抽獎）</h2>
              <p class="panel-subtitle">
                固定名單頒獎（長期服務獎、傑出表現獎等），與抽獎池及組別配額完全隔離；隨時切入頒獎或返回抽獎待機，原抽獎進度自動保留。
              </p>
            </div>
            <div class="panel-head-actions">
              <a class="btn btn-secondary btn-sm" href="#csv-manager">管理 awards.csv</a>
              <button type="button" id="btn-clear-presented" class="btn btn-secondary btn-sm">
                清除「已頒發」標記
              </button>
            </div>
          </div>

          <div id="award-presenter-toolbar" class="award-presenter-toolbar"></div>
          <div id="award-active-spotlight"></div>

          <div class="table-wrap is-scrollable">
            <table class="data-table">
              <thead>
                <tr>
                  <th>編號</th>
                  <th>頒獎部分 / 副標題</th>
                  <th class="num">人數 / 頁數</th>
                  <th>關聯影片（選填）</th>
                  <th>狀態</th>
                  <th>大屏幕切換操作</th>
                </tr>
              </thead>
              <tbody id="awards-table-body"></tbody>
            </table>
          </div>
        </section>

        <!-- Section 1.55: AI MC Live2D Director & Multilingual TTS Console -->
        <section id="aimc" class="panel">
          <div class="panel-head">
            <div>
              <div class="panel-kicker">ONIGIRI MC　 /　 LIVE CONTROL</div>
              <h2 class="panel-title">飯糰導播台</h2>
              <p class="panel-subtitle">
                按住 Shift 配合下列鍵位。急停只會停止主持聲畫。
              </p>
            </div>
            <div class="panel-head-actions">
              <button type="button" class="btn btn-secondary btn-sm" data-action="avatar-check-health">
                檢查 Live2D 連線
              </button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="avatar-prebake" data-all-voices="false">
                補齊當前聲線快取
              </button>
              <button type="button" class="btn btn-secondary btn-sm" data-direct="refresh-pack" data-offline-only="true" hidden>
                重新核對音庫
              </button>
            </div>
          </div>

          <div id="mc-controls"></div>
          <div id="aimc-director-body"></div>

          <form id="aimc-adhoc-form" class="aimc-adhoc-bar">
            <div class="aimc-adhoc-label">
              <strong id="aimc-adhoc-title">本機短句插播</strong>
              <span id="aimc-adhoc-desc">輸入已備妥音檔的台詞。未有對應音檔時留在本機。</span>
            </div>
            <div class="aimc-adhoc-controls">
              <input
                id="aimc-adhoc-input"
                class="inline-input aimc-adhoc-input"
                type="text"
                maxlength="220"
                placeholder="輸入完整本機稿件，可包含 [JA]…[/JA]"
                autocomplete="off"
              />
              <button type="submit" id="aimc-adhoc-submit" class="btn btn-primary btn-sm">
                安排插播
              </button>
            </div>
          </form>
        </section>

        <!-- Section 1.6: Seamless Video Deck & Playlist Manager -->
        <section id="videos" class="panel">
          <div class="panel-head">
            <div>
              <div class="panel-kicker">SEAMLESS VIDEO DECK · FULLSCREEN &amp; PIP</div>
              <h2 class="panel-title">無縫影片播控與播放清單</h2>
              <p class="panel-subtitle">
                支援開場、唸名與轉場影片；播中可即時無縫切換「居中全屏 ↔ 四角小視窗」，不中斷播放。影片存放於 <code class="mono">server/data/videos/</code> 並支援即時串流上傳。
              </p>
            </div>
          </div>

          <div id="video-transport-deck" class="video-deck"></div>

          <div id="video-upload-bar" class="video-upload-bar">
            <div class="video-upload-info">
              <strong>新增／覆蓋影片檔</strong>
              <span>支援 MP4 / WebM / MOV / M4V，串流直存至伺服器資料夾（支援一次多選）</span>
            </div>
            <div class="video-upload-actions">
              <span id="video-upload-progress" class="subpanel-meta" hidden></span>
              <label class="btn btn-primary btn-sm file-upload-label">
                <span>上傳影片檔</span>
                <input
                  type="file"
                  id="video-upload-input"
                  class="file-upload-input"
                  accept=".mp4,.webm,.mov,.m4v,video/mp4,video/webm,video/quicktime"
                  multiple
                />
              </label>
            </div>
          </div>

          <div class="subpanel-head">
            <h3 class="subpanel-title">播放清單與預設模式管理</h3>
            <div id="videos-playlist-meta" class="subpanel-meta"></div>
          </div>
          <div class="table-wrap is-scrollable">
            <table class="data-table">
              <thead>
                <tr>
                  <th>順序</th>
                  <th>顯示名稱 / 檔案</th>
                  <th>預設模式</th>
                  <th>預設循環</th>
                  <th>播畢行為</th>
                  <th>即時播控 / 管理</th>
                </tr>
              </thead>
              <tbody id="videos-table-body"></tbody>
            </table>
          </div>
        </section>

        <!-- Section 2: Prize Queue & Next Draw Control -->
        <section id="prizes" class="panel">
          <div class="panel-head">
            <div>
              <div class="panel-kicker">PRIZE QUEUE &amp; NEXT DRAW</div>
              <h2 class="panel-title">獎項輪次與下一輪控制</h2>
              <p class="panel-subtitle">
                依實際開抽順序（第 1 輪 → 最後一輪）排列；此控台顯示內部資格層級（Tier），投影大屏幕則保持無分級顯示。
              </p>
            </div>
          </div>

          <div id="next-draw-spotlight"></div>

          <div class="toolbar">
            <div id="prize-filter-group" class="filter-group" role="tablist" aria-label="獎項狀態篩選">
              <button type="button" class="filter-btn is-active" data-prize-filter="all">全部</button>
              <button type="button" class="filter-btn" data-prize-filter="incomplete">未完成</button>
              <button type="button" class="filter-btn" data-prize-filter="needs_redraw">待補抽</button>
              <button type="button" class="filter-btn" data-prize-filter="completed">已完成</button>
            </div>
            <div id="prize-count-hint" class="subpanel-meta"></div>
          </div>

          <div class="table-wrap is-scrollable">
            <table class="data-table">
              <thead>
                <tr>
                  <th>輪次 / 顯示標籤</th>
                  <th>編號</th>
                  <th>抽獎主題 (A)</th>
                  <th>細項獎品 (B)</th>
                  <th>內部資格層級</th>
                  <th class="num">進度（有效 / 總名額）</th>
                  <th class="num">單次抽出</th>
                  <th>狀態</th>
                  <th>下一輪控制</th>
                </tr>
              </thead>
              <tbody id="prizes-table-body"></tbody>
            </table>
          </div>
        </section>

        <!-- Section 3: Winner & Void/Redraw Audit Log -->
        <section id="records" class="panel">
          <div class="panel-head">
            <div>
              <div class="panel-kicker">WINNER &amp; VOID AUDIT LOG</div>
              <h2 class="panel-title">得獎紀錄與作廢回補稽核</h2>
              <p class="panel-subtitle">
                最新抽出的得獎者排在最上方；若現場得獎人缺席，可立即執行「作廢」退回原組別配額並一鍵切為下一輪補抽。
              </p>
            </div>
          </div>

          <div class="toolbar">
            <div id="record-filter-group" class="filter-group" role="tablist" aria-label="紀錄狀態篩選">
              <button type="button" class="filter-btn is-active" data-record-filter="all">全部</button>
              <button type="button" class="filter-btn" data-record-filter="VALID">僅有效 (VALID)</button>
              <button type="button" class="filter-btn" data-record-filter="VOIDED">僅作廢 (VOIDED)</button>
            </div>
            <div class="search-box">
              <input
                id="record-search"
                class="search-input"
                type="search"
                placeholder="搜尋姓名、票號、部門、抽獎主題 (A)、細項獎品 (B) 或組別…"
                autocomplete="off"
              />
              <button type="button" id="record-search-clear" class="btn btn-secondary btn-sm" hidden>
                清除
              </button>
            </div>
          </div>

          <div class="table-wrap is-scrollable">
            <table class="data-table">
              <thead>
                <tr>
                  <th class="num">#</th>
                  <th>時間</th>
                  <th>抽獎主題 (A)</th>
                  <th>細項獎品 (B)</th>
                  <th>得獎人 / 部門</th>
                  <th>抽獎券號 / 編號</th>
                  <th>參加者組別</th>
                  <th>狀態</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody id="records-table-body"></tbody>
            </table>
          </div>
        </section>

        <!-- Section 4: CSV Template Download & Upload Validation -->
        <section id="csv-manager" class="panel">
          <div class="panel-head">
            <div>
              <div class="panel-kicker">CSV TEMPLATES &amp; LIVE HOT-RELOAD</div>
              <h2 class="panel-title">CSV 範本下載與上傳檢核（免重啟熱更新）</h2>
              <p class="panel-subtitle">
                支援下載含 UTF-8 BOM 之三類標準範本（Excel 開啟繁體中文不亂碼）；上傳後先通過自動健康檢查方可套用並即時生效。
              </p>
            </div>
          </div>

          <div id="csv-history-banner"></div>
          <div class="csv-cards">${csvCardsHtml}</div>
          <div id="csv-validation-container"></div>
        </section>
      </div>
    </main>

    <!-- Void Confirmation Modal -->
    <div
      id="void-modal"
      class="modal-backdrop"
      hidden
      role="dialog"
      aria-modal="true"
      aria-labelledby="void-modal-title"
    >
      <div class="modal-card">
        <div class="modal-head">
          <h3 id="void-modal-title">確認作廢得獎紀錄</h3>
          <button type="button" id="void-modal-close" class="modal-close" aria-label="關閉視窗">×</button>
        </div>
        <div class="modal-body">
          <dl id="void-modal-summary" class="modal-summary"></dl>
          <p id="void-modal-note" class="modal-note">
            確認後此紀錄將永久標記為 <strong>VOIDED</strong>（該抽獎券不可再次中獎），原參加者組別已用配額將退回 1 名，並重新開放該獎項 1 個補抽缺額。
          </p>
          <label class="modal-checkbox">
            <input type="checkbox" id="void-select-redraw" checked />
            <span id="void-select-redraw-label">同時將此獎項設為下一輪補抽</span>
          </label>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-danger btn-sm" data-direct="panic-hide" style="margin-right:auto">急停 <kbd>⇧ X</kbd></button>
          <button type="button" id="void-modal-cancel" class="btn btn-secondary">取消</button>
          <button type="button" id="void-modal-confirm" class="btn btn-danger">確認作廢</button>
        </div>
      </div>
    </div>

    <!-- Non-blocking Confirmation Modal (redisplay / 2-step reset / video delete) -->
    <div
      id="confirm-modal"
      class="modal-backdrop"
      hidden
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-modal-title"
    >
      <div class="modal-card">
        <div class="modal-head">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <h3 id="confirm-modal-title">請確認操作</h3>
            <span id="confirm-modal-step" class="badge badge-warn" hidden></span>
          </div>
          <button type="button" id="confirm-modal-close" class="modal-close" aria-label="關閉視窗">×</button>
        </div>
        <div class="modal-body">
          <div id="confirm-modal-message" class="modal-note" style="white-space:pre-line;font-size:13.5px;color:var(--ink);"></div>
        </div>
        <div class="modal-footer">
          <button type="button" id="confirm-modal-panic" class="btn btn-danger btn-sm" data-direct="panic-hide" style="margin-right:auto">急停 <kbd>⇧ X</kbd></button>
          <button type="button" id="confirm-modal-cancel" class="btn btn-secondary">取消</button>
          <button type="button" id="confirm-modal-confirm" class="btn btn-danger">確認</button>
        </div>
      </div>
    </div>

    <div id="live-dock" class="live-dock" aria-label="現場常駐快控條" hidden></div>
    <div id="toast-stack" class="toast-stack" aria-live="polite"></div>
  `;

  bindEvents();
}

function bindEvents() {
  const root = document.getElementById("admin-app");
  if (!root) return;

  director = setupDirector({
    root, state: () => ui.state, request: apiRequest,
    refresh: () => fetchAdminState({ forceRender: true }),
    error: message => showToast(message, "error"),
    control: handleAvatarControl, speak: handleAvatarSpeak,
    confirm: openConfirmModal,
    blocked: () => !!(ui.isMutating || ui.voidModalRecord || ui.confirmModal || ui.connectionError)
  });
  ui.disconnectMonitor = director.disconnect;
  root.addEventListener("click", event => {
    const deskBtn = event.target.closest("[data-desk-view]");
    if (deskBtn) {
      applyDeskView(deskBtn.dataset.deskView || "all");
      return;
    }
    const navPill = event.target.closest("a.nav-pill[href^='#']");
    if (navPill) {
      const targetId = navPill.getAttribute("href").slice(1);
      const currentDesk = DESK_VIEW_MAP.get(ui.deskView) || DESK_VIEWS[0];
      if (targetId && !currentDesk.sections.includes(targetId)) {
        applyDeskView("all");
      }
    }
    const stageLink = event.target.closest("a.stage-link");
    if (stageLink) {
      if (event.defaultPrevented || event.button || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      // A background tab may stop drawing while the operator works. Request
      // one separate top-level window from this gesture. With noopener a
      // successful open can return null too, so never retry automatically.
      window.open(stageLink.href, "_blank", "popup,width=1440,height=810,noopener,noreferrer");
      showToast("投影請保持獨立視窗可見。若未有新視窗，按住 Shift 再按連結。", "info", 5500);
      return;
    }
    const prizeFilterBtn = event.target.closest("[data-prize-filter]");
    if (prizeFilterBtn) {
      ui.prizeFilter = prizeFilterBtn.dataset.prizeFilter || "all";
      renderPrizeSection();
      return;
    }

    const recordFilterBtn = event.target.closest("[data-record-filter]");
    if (recordFilterBtn) {
      ui.recordFilter = recordFilterBtn.dataset.recordFilter || "all";
      renderRecordsSection();
      return;
    }

    const actionEl = event.target.closest("[data-action]");
    if (!actionEl) return;

    const action = actionEl.dataset.action;
    if (action === "select-prize") {
      const prizeId = actionEl.dataset.prizeId;
      if (prizeId) handleSelectPrize(prizeId, actionEl);
    } else if (action === "open-void") {
      const recordId = actionEl.dataset.recordId;
      if (recordId) openVoidModal(recordId);
    } else if (action === "apply-csv") {
      handleApplyCsv();
    } else if (action === "clear-csv") {
      ui.csvPreview = null;
      renderCsvValidationPanel();
      updateActiveCsvCardHighlight();
    } else if (action === "award-present") {
      const sectionId = actionEl.dataset.sectionId;
      const skipCover = actionEl.dataset.skipCover === "true";
      if (sectionId) handlePresentAward({ sectionId, skipCover, displayOnly: actionEl.dataset.displayOnly === "true" });
    } else if (action === "award-present-video") {
      const sectionId = actionEl.dataset.sectionId;
      if (sectionId) {
        handlePresentAward({
          sectionId,
          skipCover: true,
          playLinkedVideo: true,
          videoMode: "corner"
        });
      }
    } else if (action === "award-nav") {
      const navAction = actionEl.dataset.navAction;
      if (navAction) handleNavigateAward(navAction);
    } else if (action === "award-exit") {
      const stopVideo = actionEl.dataset.stopVideo === "true";
      handleExitAward({ stopVideo });
    } else if (action === "video-cmd") {
      const cmd = actionEl.dataset.cmd;
      if (!cmd) return;
      const payload = { action: cmd };
      if (actionEl.dataset.filename) payload.filename = actionEl.dataset.filename;
      if (actionEl.dataset.mode) payload.mode = actionEl.dataset.mode;
      if (actionEl.dataset.corner) payload.corner = actionEl.dataset.corner;
      if (actionEl.dataset.cornerSize) payload.cornerSize = actionEl.dataset.cornerSize;
      if (actionEl.dataset.endBehavior) payload.endBehavior = actionEl.dataset.endBehavior;
      if (actionEl.dataset.loop !== undefined) payload.loop = actionEl.dataset.loop === "true";
      if (actionEl.dataset.muted !== undefined) payload.muted = actionEl.dataset.muted === "true";
      handleVideoControl(payload);
    } else if (action === "video-move") {
      const filename = actionEl.dataset.filename;
      const dir = Number(actionEl.dataset.dir || 0);
      if (filename && dir) handleMovePlaylistItem(filename, dir);
    } else if (action === "video-delete") {
      const filename = actionEl.dataset.filename;
      if (filename) handleDeleteVideo(filename);
    } else if (action === "reset-facial") {
      handleAvatarControl({ action: "set-expression", leftEye: "inherit", rightEye: "inherit", mouth: "inherit" });
    } else if (action === "avatar-cmd") {
      const cmd = actionEl.dataset.cmd;
      if (!cmd) return;
      const payload = { action: cmd };
      if (actionEl.dataset.slotOverride !== undefined) payload.slotOverride = actionEl.dataset.slotOverride;
      if (actionEl.dataset.voiceId) payload.voiceId = actionEl.dataset.voiceId;
      if (actionEl.dataset.presenterMode) payload.presenterMode = actionEl.dataset.presenterMode;
      if (actionEl.dataset.muted !== undefined) payload.muted = actionEl.dataset.muted === "true";
      if (actionEl.dataset.enabled !== undefined) payload.enabled = actionEl.dataset.enabled === "true";
      if (actionEl.dataset.expression) payload.expression = actionEl.dataset.expression;
      if (actionEl.dataset.motion) payload.motionPreset = actionEl.dataset.motion;
      if (actionEl.dataset.props) {
        payload.props = actionEl.dataset.props.split(",").map(s => s.trim()).filter(Boolean);
      } else if (actionEl.dataset.prop) {
        payload.props = [actionEl.dataset.prop];
      } else if (actionEl.dataset.clearProps === "true") {
        payload.props = [];
      }
      handleAvatarControl(payload);
    } else if (action === "avatar-speak-preset") {
      const presetId = actionEl.dataset.presetId;
      if (presetId) handleAvatarSpeak({ presetId });
    } else if (action === "avatar-prebake") {
      const allVoices = actionEl.dataset.allVoices === "true";
      handleAvatarPrebake({ allVoices });
    } else if (action === "avatar-check-health") {
      handleAvatarCheckHealth();
    }
  });

  root.addEventListener("change", event => {
    const target = event.target;
    if (!target) return;
    if (target.matches("[data-facial-channel]")) {
      const channel = target.dataset.facialChannel;
      void handleAvatarControl({ action: "set-expression", [channel]: target.value || "inherit" })
        .finally(syncFacialControls);
    } else if (target.matches("[data-playlist-field]")) {
      const filename = target.dataset.filename;
      const field = target.dataset.playlistField;
      if (!filename || !field) return;
      const value = target.type === "checkbox" ? target.checked : target.value;
      handleUpdatePlaylistField(filename, field, value);
    } else if (target.id === "video-seek-range") {
      ui.isSeeking = false;
      const sec = Number(target.value);
      if (Number.isFinite(sec)) {
        handleVideoControl({ action: "seek", seekTargetSec: sec }, { silent: true });
      }
    } else if (target.id === "video-volume-range") {
      const pct = Number(target.value);
      if (Number.isFinite(pct)) {
        handleVideoControl({ action: "config", volume: pct / 100, muted: pct <= 0 }, { silent: true });
      }
    }
  });

  root.addEventListener("input", event => {
    const target = event.target;
    if (!target) return;
    if (target.id === "video-seek-range") {
      ui.isSeeking = true;
      const timeLabel = document.getElementById("video-time-current");
      if (timeLabel) timeLabel.textContent = formatMediaTime(Number(target.value));
    } else if (target.id === "video-volume-range") {
      const volLabel = document.getElementById("video-volume-label");
      if (volLabel) volLabel.textContent = `${Math.round(Number(target.value) || 0)}%`;
    }
  });

  const clearPresentedBtn = document.getElementById("btn-clear-presented");
  if (clearPresentedBtn) {
    clearPresentedBtn.addEventListener("click", handleClearPresentedAwards);
  }

  const adhocForm = document.getElementById("aimc-adhoc-form");
  if (adhocForm) {
    adhocForm.addEventListener("submit", event => {
      event.preventDefault();
      const inputEl = document.getElementById("aimc-adhoc-input");
      const text = inputEl ? inputEl.value.trim() : "";
      if (!text) {
        showToast("請先輸入要播報的台詞", "error");
        return;
      }
      handleAvatarSpeak({ text, clearInputEl: inputEl });
    });
  }

  const videoUploadInput = document.getElementById("video-upload-input");
  if (videoUploadInput) {
    videoUploadInput.addEventListener("change", () => {
      const files = Array.from(videoUploadInput.files || []);
      videoUploadInput.value = "";
      if (files.length > 0) handleUploadVideos(files);
    });
  }

  const videoUploadBar = document.getElementById("video-upload-bar");
  if (videoUploadBar) {
    videoUploadBar.addEventListener("dragover", event => {
      event.preventDefault();
      videoUploadBar.classList.add("is-dragover");
    });
    videoUploadBar.addEventListener("dragleave", () => {
      videoUploadBar.classList.remove("is-dragover");
    });
    videoUploadBar.addEventListener("drop", event => {
      event.preventDefault();
      videoUploadBar.classList.remove("is-dragover");
      const files = Array.from(event.dataTransfer?.files || []);
      if (files.length > 0) handleUploadVideos(files);
    });
  }

  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      fetchAdminState({ forceRender: true, showToastOnSuccess: true });
    });
  }

  const resetBtn = document.getElementById("btn-reset");
  if (resetBtn) {
    resetBtn.addEventListener("click", handleResetAll);
  }

  const searchInput = document.getElementById("record-search");
  const searchClearBtn = document.getElementById("record-search-clear");
  if (searchInput) {
    searchInput.addEventListener("input", () => {
      ui.recordQuery = searchInput.value;
      if (searchClearBtn) searchClearBtn.hidden = ui.recordQuery.trim().length === 0;
      renderRecordsSection();
    });
  }
  if (searchClearBtn && searchInput) {
    searchClearBtn.addEventListener("click", () => {
      ui.recordQuery = "";
      searchInput.value = "";
      searchClearBtn.hidden = true;
      renderRecordsSection();
      searchInput.focus();
    });
  }

  let csvRead = 0;
  const fileInputs = root.querySelectorAll("[data-csv-input]");
  fileInputs.forEach(input => {
    input.addEventListener("change", () => {
      const file = input.files && input.files[0];
      const kind = input.dataset.csvInput;
      if (!file || !kind) return;
      if (ui.csvPreview?.applying) {
        input.value = "";
        return showToast("請先等候目前檔案完成套用", "info");
      }
      const read = ++csvRead;
      ui.csvPreview = null;
      renderCsvValidationPanel();
      input.value = "";

      const reader = new FileReader();
      reader.onload = () => {
        if (read !== csvRead) return;
        const csvText = typeof reader.result === "string" ? reader.result : "";
        handleValidateCsv(kind, file.name, csvText);
      };
      reader.onerror = () => {
        if (read !== csvRead) return;
        showToast(`讀取檔案「${file.name}」失敗，請確認檔案未受損且為 UTF-8 編碼`, "error");
      };
      reader.readAsText(file, "UTF-8");
    });
  });

  const modalBackdrop = document.getElementById("void-modal");
  const modalClose = document.getElementById("void-modal-close");
  const modalCancel = document.getElementById("void-modal-cancel");
  const modalConfirm = document.getElementById("void-modal-confirm");

  if (modalClose) modalClose.addEventListener("click", closeVoidModal);
  if (modalCancel) modalCancel.addEventListener("click", closeVoidModal);
  if (modalConfirm) modalConfirm.addEventListener("click", handleConfirmVoid);
  if (modalBackdrop) {
    modalBackdrop.addEventListener("click", event => {
      if (event.target === modalBackdrop) closeVoidModal();
    });
  }

  const confirmBackdrop = document.getElementById("confirm-modal");
  const confirmClose = document.getElementById("confirm-modal-close");
  const confirmCancel = document.getElementById("confirm-modal-cancel");
  const confirmOk = document.getElementById("confirm-modal-confirm");

  if (confirmClose) confirmClose.addEventListener("click", () => closeConfirmModal(false));
  if (confirmCancel) confirmCancel.addEventListener("click", () => closeConfirmModal(false));
  if (confirmOk) confirmOk.addEventListener("click", handleConfirmModalProceed);
  if (confirmBackdrop) {
    confirmBackdrop.addEventListener("click", event => {
      if (event.target === confirmBackdrop) closeConfirmModal(false);
    });
  }

  document.addEventListener("keydown", event => {
    if (event.key === "Tab") {
      const activeModal = getActiveModal();
      if (!activeModal) return;
      const elements = getModalFocusableElements(activeModal);
      const first = elements[0];
      const last = elements.at(-1);
      const current = document.activeElement;
      if (!elements.includes(current) || current === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
      return;
    }
    if (event.key === "Escape") {
      if (ui.confirmModal) {
        closeConfirmModal(false);
      } else if (ui.voidModalRecord && !ui.voidSubmitting) {
        closeVoidModal();
      }
    }
  });
}

function applyDeskView(viewId) {
  const view = DESK_VIEW_MAP.get(viewId) || DESK_VIEWS[0];
  ui.deskView = view.id;
  const visibleSet = new Set(view.sections);
  const allSectionIds = DESK_VIEWS[0].sections;
  for (const id of allSectionIds) {
    const el = document.getElementById(id);
    if (el) el.hidden = !visibleSet.has(id);
  }
  document.querySelectorAll("#desk-view-switcher [data-desk-view]").forEach(btn => {
    const active = btn.dataset.deskView === view.id;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
  document.querySelectorAll("#section-nav a.nav-pill[href^='#']").forEach(link => {
    const id = link.getAttribute("href").slice(1);
    link.style.opacity = visibleSet.has(id) ? "" : "0.52";
  });
  const hint = document.getElementById("desk-view-hint");
  if (hint) {
    hint.textContent = view.id === "all"
      ? "目前顯示：全覽（所有控台區塊）"
      : `目前工作視圖：${view.label}（點擊頁首導覽可隨時切回全覽）`;
  }
}

function setAdminBackgroundInert(active) {
  if (!active && (ui.confirmModal || ui.voidModalRecord)) return;
  for (const el of document.querySelectorAll("header.admin-header, main.admin-shell, #live-dock")) {
    el.inert = Boolean(active);
  }
}

function getActiveModal() {
  const confirm = ui.confirmModal && document.getElementById("confirm-modal");
  if (confirm && !confirm.hidden) return confirm;
  const voidModal = ui.voidModalRecord && document.getElementById("void-modal");
  return voidModal && !voidModal.hidden ? voidModal : null;
}

function getModalFocusableElements(modal) {
  return Array.from(modal.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'))
    .filter(el => !el.disabled && !el.hidden && !el.closest("[hidden]"));
}

function renderConfirmModalStep() {
  const ctx = ui.confirmModal;
  const modal = document.getElementById("confirm-modal");
  if (!ctx || !modal) return;
  const step = ctx.steps[ctx.stepIndex];
  const titleEl = document.getElementById("confirm-modal-title");
  const stepEl = document.getElementById("confirm-modal-step");
  const msgEl = document.getElementById("confirm-modal-message");
  const cancelBtn = document.getElementById("confirm-modal-cancel");
  const okBtn = document.getElementById("confirm-modal-confirm");

  modal.dataset.confirmKind = ctx.kind || "confirm";
  modal.dataset.confirmStep = String(ctx.stepIndex + 1);
  if (titleEl) titleEl.textContent = step.title || "請確認操作";
  if (stepEl) {
    if (ctx.steps.length > 1) {
      stepEl.hidden = false;
      stepEl.textContent = `步驟 ${ctx.stepIndex + 1} / ${ctx.steps.length}`;
    } else {
      stepEl.hidden = true;
      stepEl.textContent = "";
    }
  }
  if (msgEl) msgEl.textContent = step.message || "";
  if (cancelBtn) cancelBtn.textContent = step.cancelLabel || "取消";
  if (okBtn) {
    const variant = step.variant || "danger";
    okBtn.className = `btn btn-${variant}`;
    okBtn.textContent = step.confirmLabel || "確認";
    okBtn.disabled = false;
  }
  modal.hidden = false;
  // Focus a modal button (never a text input) so mcKeys.cjs keeps Shift+X panic active.
  const targetBtn = (step.variant || "danger") === "danger" ? cancelBtn || okBtn : okBtn || cancelBtn;
  if (targetBtn) targetBtn.focus();
}

function openConfirmModal(options = {}) {
  if (ui.confirmModal) return Promise.resolve(false);
  const steps = Array.isArray(options.steps) && options.steps.length > 0
    ? options.steps
    : [{
        title: options.title || "請確認操作",
        message: options.message || "",
        confirmLabel: options.confirmLabel || "確認",
        cancelLabel: options.cancelLabel || "取消",
        variant: options.variant || "danger"
      }];
  return new Promise(resolve => {
    ui.confirmModal = {
      kind: options.kind || "confirm",
      steps,
      stepIndex: 0,
      previousFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      resolve
    };
    setAdminBackgroundInert(true);
    renderConfirmModalStep();
  });
}

function handleConfirmModalProceed() {
  const ctx = ui.confirmModal;
  if (!ctx) return;
  if (ctx.stepIndex + 1 < ctx.steps.length) {
    ctx.stepIndex += 1;
    renderConfirmModalStep();
    return;
  }
  closeConfirmModal(true);
}

function closeConfirmModal(result) {
  const ctx = ui.confirmModal;
  if (!ctx) return;
  ui.confirmModal = null;
  const modal = document.getElementById("confirm-modal");
  if (modal) {
    modal.hidden = true;
    delete modal.dataset.confirmKind;
    delete modal.dataset.confirmStep;
  }
  setAdminBackgroundInert(false);
  if (ctx.previousFocus?.isConnected && !ctx.previousFocus.disabled) {
    try { ctx.previousFocus.focus(); } catch (_) {}
  }
  ctx.resolve(Boolean(result));
}

function updateSyncPill() {
  const pill = document.getElementById("sync-pill");
  const textEl = document.getElementById("sync-text");
  if (!pill || !textEl) return;
  const tag = document.getElementById("show-context");
  const context = showContext(ui.state?.director, ui.connectionError);
  if (tag && tag.dataset.kind !== context.kind) {
    tag.dataset.kind = context.kind;
    tag.textContent = context.label;
  }

  let announceKey;
  let announceText;
  pill.classList.toggle("is-error", Boolean(ui.connectionError));
  if (ui.connectionError) {
    announceKey = `error:${ui.state ? "v" + (ui.state.version ?? "?") : ui.connectionError}`;
    announceText = ui.state
      ? `同步中斷（上次 v${ui.state.version ?? "?"}）· 自動重試中`
      : `連線中斷：${ui.connectionError}`;
    textEl.textContent = announceText;
  } else if (!ui.state) {
    announceKey = "connecting";
    announceText = "連線中…";
    textEl.textContent = announceText;
  } else {
    const ver = ui.state.version ?? 0;
    textEl.textContent = `即時同步 v${ver} · ${formatClock(ui.lastSyncAt)}`;
    announceKey = `synced-v${ver}`;
    announceText = `已同步至第 ${ver} 版`;
  }
  if (announceKey !== ui.lastSyncAnnounceKey) {
    const status = document.getElementById("sync-live-status");
    if (status) status.textContent = announceText;
    ui.lastSyncAnnounceKey = announceKey;
  }
}

function renderNavCounts() {
  const state = ui.state;
  if (!state) return;

  const pools = state.stats?.pools || [];
  const poolWarnings = state.stats?.poolWarnings || [];
  const shortageCount = Math.max(
    poolWarnings.length,
    pools.filter(p => p.shortageWarning).length
  );
  const healthErrors = state.health?.errors?.length || 0;
  const totalAlerts = shortageCount + healthErrors;

  const warnBadge = document.getElementById("nav-count-warnings");
  if (warnBadge) {
    if (totalAlerts > 0) {
      warnBadge.hidden = false;
      warnBadge.textContent = `警示 ${totalAlerts}`;
      warnBadge.className = "nav-count is-alert";
    } else {
      warnBadge.hidden = true;
    }
  }

  const prizes = getOrderedPrizes(state);
  const redrawCount = prizes.filter(p => p.status === "needs_redraw").length;
  const incompleteCount = prizes.filter(p => p.remaining > 0).length;
  const prizeBadge = document.getElementById("nav-count-prizes");
  if (prizeBadge) {
    if (redrawCount > 0) {
      prizeBadge.textContent = `待補抽 ${redrawCount}`;
      prizeBadge.className = "nav-count is-warn";
    } else {
      prizeBadge.textContent = `餘 ${incompleteCount}/${prizes.length}`;
      prizeBadge.className = "nav-count";
    }
  }

  const records = Array.isArray(state.records) ? state.records : [];
  const recordBadge = document.getElementById("nav-count-records");
  if (recordBadge) {
    recordBadge.textContent = String(records.length);
  }

  const awardSections = state.awards?.sections || [];
  const awardBadge = document.getElementById("nav-count-awards");
  if (awardBadge) {
    if (state.stageMode === "award") {
      awardBadge.textContent = "頒獎中";
      awardBadge.className = "nav-count is-live";
    } else {
      awardBadge.textContent = `${awardSections.length} 段`;
      awardBadge.className = "nav-count";
    }
  }

  const videoItems = state.videos?.items || [];
  const activeVideo = state.videos?.active;
  const videoBadge = document.getElementById("nav-count-videos");
  if (videoBadge) {
    if (activeVideo?.active) {
      videoBadge.textContent = activeVideo.mode === "corner" ? "角落播" : "全屏播";
      videoBadge.className = "nav-count is-live";
    } else {
      videoBadge.textContent = `${videoItems.length} 支`;
      videoBadge.className = "nav-count";
    }
  }

  const csvBadge = document.getElementById("nav-count-csv");
  if (csvBadge) {
    csvBadge.hidden = !state.hasHistory;
    csvBadge.textContent = "已開獎保護";
    csvBadge.className = "nav-count is-warn";
  }

  const aimcBadge = document.getElementById("nav-count-aimc");
  if (aimcBadge) {
    const av = state.avatar || {};
    if (!av.enabled) {
      aimcBadge.textContent = "已隱藏";
      aimcBadge.className = "nav-count is-warn";
    } else if (av.suppressedByVideo) {
      aimcBadge.textContent = "讓位影片";
      aimcBadge.className = "nav-count";
    } else if (av.live2dHealth?.online) {
      aimcBadge.textContent = "Live2D 在線";
      aimcBadge.className = "nav-count is-live";
    } else {
      aimcBadge.textContent = "語音備援";
      aimcBadge.className = "nav-count";
    }
  }
}

function buildAlertDiffKey(state) {
  const pools = state?.stats?.pools || [];
  const poolWarnings = Array.isArray(state?.stats?.poolWarnings) ? state.stats.poolWarnings : [];
  const shortagePools = pools
    .filter(p => p.shortageWarning)
    .map(p => [p.pool, p.remainingEligible, p.remainingQuota, p.effectiveRemainingQuota]);
  const redrawPrizes = state
    ? getOrderedPrizes(state)
        .filter(p => p.status === "needs_redraw")
        .map(p => [p.prizeId, p.label || "", p.itemName, p.remaining, p.prizeId === state.selectedPrizeId])
    : [];
  const autoplayMutedActive = Boolean(
    state?.videos?.telemetry?.autoplayMuted &&
      state?.videos?.active?.active &&
      !state?.videos?.active?.muted
  );
  const mirror = state?.mirror;
  const mirrorErr = mirror?.enabled && mirror.status === "error"
    ? [mirror.lastError || "", mirror.lagCommits ?? 0, mirror.lastSyncedDigest || "", mirror.lastSyncedAt || ""]
    : null;
  return JSON.stringify({
    epoch: state?.serverEpoch ?? null,
    connErr: ui.connectionError || null,
    storageErr: state?.storageError || null,
    poolWarnings,
    shortagePools,
    healthOk: state?.health ? Boolean(state.health.ok) : true,
    healthErrors: Array.isArray(state?.health?.errors) ? state.health.errors : [],
    autoplayMutedActive,
    awardsErrors: Array.isArray(state?.awards?.errors) ? state.awards.errors : [],
    redrawPrizes,
    voidPrompt: state?.voidPrompt ?? null,
    drawKeyLocked: Boolean(state?.drawKeyLocked),
    mirrorErr
  });
}

function renderAlertBanners({ force = false } = {}) {
  const container = document.getElementById("alert-stack");
  if (!container) return;

  const state = ui.state;
  const nextKey = buildAlertDiffKey(state);
  if (!force && nextKey === ui.lastAlertKey) return;

  // Preserve keyboard focus inside #alert-stack if an operator was focused on a redraw button.
  let focusedPrizeId = null;
  if (document.activeElement && container.contains(document.activeElement)) {
    focusedPrizeId = document.activeElement.getAttribute?.("data-prize-id") || null;
  }

  const banners = [];

  if (ui.connectionError) {
    banners.push(`
      <div class="alert-banner is-error" role="alert">
        <div class="alert-body">
          <div class="alert-title">伺服器連線暫時中斷</div>
          <div>${escapeHtml(ui.connectionError)}（系統每 2 秒自動重試，或可點擊右上角 ↻ 手動同步）</div>
        </div>
      </div>
    `);
  }

  if (state) {
    if (state.storageError && state.health?.ok !== false) {
      banners.push(`
        <div class="alert-banner is-error" role="alert">
          <div class="alert-body">
            <div class="alert-title">⚠ 抽獎主檔狀態異常</div>
            <div>${escapeHtml(state.storageError)}</div>
          </div>
        </div>
      `);
    }

    const pools = state.stats?.pools || [];
    const poolWarnings = Array.isArray(state.stats?.poolWarnings) ? state.stats.poolWarnings : [];
    const shortagePools = pools.filter(p => p.shortageWarning);

    if (poolWarnings.length > 0 || shortagePools.length > 0) {
      const items =
        poolWarnings.length > 0
          ? poolWarnings.map(w =>
              typeof w === "string"
                ? w
                : w.message ||
                  `組別「${w.pool}」剩餘可用人數 (${w.remainingEligible}) 低於剩餘配額 (${w.remainingQuota})`
            )
          : shortagePools.map(
              p =>
                `組別「${p.pool}」剩餘可用人數 (${p.remainingEligible}) 低於剩餘配額 (${p.remainingQuota})，實質上限已降為 ${p.effectiveRemainingQuota}`
            );

      banners.push(`
        <div class="alert-banner is-error" role="alert">
          <div class="alert-body">
            <div class="alert-title">⚠ 組別可用人數不足警示（Pool Shortage Warning）</div>
            <ul class="alert-list">
              ${items.map(msg => `<li>${escapeHtml(msg)}</li>`).join("")}
            </ul>
          </div>
        </div>
      `);
    }

    if (state.health && state.health.ok === false) {
      const errs = Array.isArray(state.health.errors) ? state.health.errors : [];
      banners.push(`
        <div class="alert-banner is-error" role="alert">
          <div class="alert-body">
            <div class="alert-title">⚠ 目前設定檔健康檢查存在 ${errs.length || "未解決"} 項錯誤</div>
            ${
              errs.length > 0
                ? `<ul class="alert-list">${errs.map(e => `<li>${escapeHtml(e)}</li>`).join("")}</ul>`
                : `<div>請展開下方「設定檔自動健康檢查表」檢視詳細錯誤並重新上傳修正後的 CSV。</div>`
            }
          </div>
        </div>
      `);
    }

    if (state.mirror?.enabled && state.mirror.status === "error") {
      const syncedShort = state.mirror.lastSyncedDigest ? state.mirror.lastSyncedDigest.slice(0, 12) : "尚無";
      banners.push(`
        <div class="alert-banner is-warning" role="alert">
          <div class="alert-body">
            <div class="alert-title">⚠ USB 鏡像寫入失敗（本機主檔與 .bak 仍正常保存）</div>
            <div>
              ${escapeHtml(state.mirror.lastError || "目標裝置暫時無法存取")} ·
              目前落後 <strong>${escapeHtml(state.mirror.lagCommits ?? 0)}</strong> 筆提交（上次有效摘要 <span class="mono">${escapeHtml(syncedShort)}</span>）。重新插回 USB 後將自動補齊。
            </div>
          </div>
        </div>
      `);
    }

    if (state.videos?.telemetry?.autoplayMuted && state.videos?.active?.active && !state.videos?.active?.muted) {
      banners.push(`
        <div class="alert-banner is-warning" role="alert">
          <div class="alert-body">
            <div class="alert-title">🔇 大螢幕尚未解鎖聲音（自動降級為靜音起播）</div>
            <div>瀏覽器安全限制會阻擋未點擊過頁面的有聲自動播放；請在獨立投影視窗的空白角落按一下，避開開抽區。核對音訊就緒及目前播報位置。</div>
          </div>
        </div>
      `);
    }

    if (Array.isArray(state.awards?.errors) && state.awards.errors.length > 0) {
      banners.push(`
        <div class="alert-banner is-warning" role="alert">
          <div class="alert-body">
            <div class="alert-title">⚠ 頒獎名單 awards.csv 解析異常（不影響抽獎進行）</div>
            <ul class="alert-list">
              ${state.awards.errors.map(err => `<li>${escapeHtml(err)}</li>`).join("")}
            </ul>
          </div>
        </div>
      `);
    }

    const redrawPrizes = getOrderedPrizes(state).filter(p => p.status === "needs_redraw");
    if (redrawPrizes.length > 0) {
      const chips = redrawPrizes
        .map(prize => {
          const isCurrent = prize.prizeId === state.selectedPrizeId;
          const label = getPrizeDisplayLabel(prize);
          return `
            <span class="redraw-chip">
              <span>${escapeHtml(label)} · ${escapeHtml(prize.itemName)}（缺 ${escapeHtml(prize.remaining)} 名）</span>
              ${
                isCurrent
                  ? `<span class="badge badge-teal">已設為下一輪</span>`
                  : `<button
                      type="button"
                      class="btn btn-accent btn-sm"
                      data-action="select-prize"
                      ${selectionGuard(state)}
                      data-prize-id="${escapeHtml(prize.prizeId)}"
                    >切為下一輪補抽</button>`
              }
            </span>
          `;
        })
        .join("");

      banners.push(`
        <div class="alert-banner is-redraw">
          <div class="alert-body">
            <div class="alert-title">待補抽獎項提醒（共 ${redrawPrizes.length} 個獎項有作廢缺額）</div>
            <div class="redraw-quick-list">${chips}</div>
          </div>
        </div>
      `);
    }
  }

  container.innerHTML = banners.join("");
  ui.lastAlertKey = nextKey;

  if (focusedPrizeId) {
    const escapedId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(focusedPrizeId) : focusedPrizeId.replace(/"/g, '\\"');
    const targetBtn = container.querySelector(`button[data-action="select-prize"][data-prize-id="${escapedId}"]:not(:disabled)`);
    if (targetBtn) targetBtn.focus();
  }
}

function renderMirrorStatus({ force = false } = {}) {
  const bar = document.getElementById("mirror-status-bar");
  if (!bar) return;
  const mirror = ui.state?.mirror;
  const key = mirror?.enabled
    ? JSON.stringify([mirror.status, mirror.lastSyncedDigest, mirror.lastSyncedAt, mirror.lagCommits, mirror.commitSeq, mirror.syncedSeq, mirror.lastError])
    : "disabled";
  if (!force && key === ui.lastMirrorKey) return;
  ui.lastMirrorKey = key;

  if (!mirror?.enabled) {
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }

  const badgeMap = {
    synced: ["badge-ok", "USB 鏡像已同步"],
    syncing: ["badge-teal", "USB 鏡像同步中…"],
    error: ["badge-error", "USB 鏡像異常"],
    idle: ["badge-neutral", "USB 鏡像待命"]
  };
  const [badgeCls, badgeLabel] = badgeMap[mirror.status] || badgeMap.idle;
  const digestShort = mirror.lastSyncedDigest ? mirror.lastSyncedDigest.slice(0, 12) : "—";
  const syncedTime = formatIsoTime(mirror.lastSyncedAt);
  const lag = Number(mirror.lagCommits || 0);
  const lagBadge = lag > 0
    ? `<span class="badge ${mirror.status === "error" ? "badge-error" : "badge-warn"}">落後 ${escapeHtml(lag)} 筆提交</span>`
    : `<span class="badge badge-ok">零延遲</span>`;

  bar.hidden = false;
  bar.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 16px;border-radius:12px;border:1px solid var(--edge);background:var(--paper);font-size:12.5px;">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span class="badge ${badgeCls}">${badgeLabel}</span>
        ${lagBadge}
        <span>最後同步摘要：<code class="mono" title="${escapeHtml(mirror.lastSyncedDigest || "")}">${escapeHtml(digestShort)}</code></span>
        <span>·</span>
        <span title="${escapeHtml(syncedTime.full)}">同步時間：<strong class="mono">${escapeHtml(syncedTime.short)}</strong></span>
        <span>·</span>
        <span class="mono" style="color:var(--muted);">序號 ${escapeHtml(mirror.syncedSeq ?? 0)} / ${escapeHtml(mirror.commitSeq ?? 0)}</span>
      </div>
      <div style="color:var(--muted);font-size:12px;overflow-wrap:anywhere;">
        ${mirror.lastError ? `<span style="color:var(--danger);font-weight:700;">${escapeHtml(mirror.lastError)}</span>` : escapeHtml(mirror.dir || "")}
      </div>
    </div>
  `;
}

function renderDashboardSection() {
  const state = ui.state;
  if (!state) return;

  const stats = state.stats || {};
  const pools = Array.isArray(stats.pools) ? stats.pools : [];
  const ft = stats.ft || {};
  const totals = stats.totals || {};
  const ds = state.datasetSummary || {};
  const records = Array.isArray(state.records) ? state.records : [];
  const health = state.health || { ok: true, checks: [], errors: [], warnings: [] };

  const totalParticipants = totals.totalParticipants ?? ds.participants ?? 0;
  const eligibleParticipants = totals.eligibleParticipants ?? ds.eligible ?? 0;
  const remainingEligible =
    totals.remainingEligible ?? pools.reduce((sum, p) => sum + (p.remainingEligible || 0), 0);

  const totalPrizeSlots = totals.totalPrizeSlots ?? ds.totalSlots ?? 0;
  const totalValidWinners =
    totals.totalValidWinners ?? records.filter(r => r.status === "VALID").length;
  const totalVoided =
    totals.totalVoided ?? records.filter(r => r.status === "VOIDED").length;
  const totalRemainingSlots =
    totals.totalRemainingPrizeSlots ?? Math.max(0, totalPrizeSlots - totalValidWinners);

  const ftValidSmallMedium = ft.validSmallMedium ?? 0;
  const ftSmallMediumCap = ft.smallMediumCap ?? 0;
  const ftSmallMediumRemaining = ft.smallMediumRemaining ?? 0;
  const ftTotalQuota = ft.totalQuota ?? 0;
  const ftValidTotal = ft.validTotal ?? 0;
  const ftEffectiveRemaining = ft.effectiveRemainingTotal ?? 0;
  const totalLargeGrandSlots = ft.totalLargeGrandSlots ?? 0;
  const remainingLargeGrandSlots = ft.remainingLargeGrandSlots ?? 0;
  const safeguardActive = Boolean(
    ft.safeguardActive ?? (ftSmallMediumRemaining === 0 && remainingLargeGrandSlots > 0)
  );

  // Header health badge
  const dashHealthBadge = document.getElementById("dashboard-health-badge");
  if (dashHealthBadge) {
    dashHealthBadge.innerHTML = health.ok
      ? `<span class="badge badge-ok">設定檔健康檢查通過（${(health.checks || []).length} 項）</span>`
      : `<span class="badge badge-error">健康檢查發現 ${(health.errors || []).length} 項錯誤</span>`;
  }

  // 4 KPI Cards
  const kpiGrid = document.getElementById("kpi-grid");
  if (kpiGrid) {
    const drawPct = clampPercent(totalValidWinners, totalPrizeSlots);
    const ftSmPct = clampPercent(ftValidSmallMedium, ftSmallMediumCap);
    const lgDrawn = Math.max(0, totalLargeGrandSlots - remainingLargeGrandSlots);
    const lgPct = clampPercent(lgDrawn, totalLargeGrandSlots);

    kpiGrid.innerHTML = `
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">總票數 ／ 合資格人數</span>
          <span class="badge badge-teal">尚餘可用 ${escapeHtml(remainingEligible)}</span>
        </div>
        <div class="kpi-value">
          ${escapeHtml(eligibleParticipants)} <small>/ ${escapeHtml(totalParticipants)} 人</small>
        </div>
        <div class="kpi-sub">
          不合資格 ${escapeHtml(Math.max(0, totalParticipants - eligibleParticipants))} 人 · 共 ${escapeHtml(pools.length)} 個組別
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">獎項有效抽出 ／ 總名額</span>
          ${
            totalVoided > 0
              ? `<span class="badge badge-error">作廢 ${escapeHtml(totalVoided)}</span>`
              : `<span class="badge badge-neutral">作廢 0</span>`
          }
        </div>
        <div class="kpi-value">
          ${escapeHtml(totalValidWinners)} <small>/ ${escapeHtml(totalPrizeSlots)} 名</small>
        </div>
        <div class="meter-track">
          <div class="meter-fill is-ok" style="width: ${drawPct}%"></div>
        </div>
        <div class="kpi-sub">
          尚未抽出 ${escapeHtml(totalRemainingSlots)} 名（完成度 ${drawPct}%）
        </div>
      </div>

      <div class="kpi-card ${safeguardActive ? "is-safeguard" : ""}">
        <div class="kpi-head">
          <span class="kpi-label">FT Small + Medium 已抽 ／ 上限</span>
          ${
            safeguardActive
              ? `<span class="badge badge-gold">FT Safeguard 啟動中</span>`
              : `<span class="badge badge-teal">尚可用 ${escapeHtml(ftSmallMediumRemaining)}</span>`
          }
        </div>
        <div class="kpi-value">
          ${escapeHtml(ftValidSmallMedium)} <small>/ ${escapeHtml(ftSmallMediumCap)}</small>
        </div>
        <div class="meter-track">
          <div class="meter-fill ${safeguardActive ? "is-gold" : ""}" style="width: ${ftSmPct}%"></div>
        </div>
        <div class="kpi-sub">
          全體 FT 有效總計 ${escapeHtml(ftValidTotal)} / ${escapeHtml(ftTotalQuota)}（含 Large+Grand ${escapeHtml(ft.validLargeGrand ?? 0)}）
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Large + Grand 保留名額</span>
          <span class="badge badge-gold">專留正職 FT</span>
        </div>
        <div class="kpi-value">
          ${escapeHtml(remainingLargeGrandSlots)} <small>/ ${escapeHtml(totalLargeGrandSlots)} 名未抽</small>
        </div>
        <div class="meter-track">
          <div class="meter-fill is-gold" style="width: ${lgPct}%"></div>
        </div>
        <div class="kpi-sub">
          FT 實質剩餘總配額 ${escapeHtml(ftEffectiveRemaining)} 名可供承接
        </div>
      </div>
    `;
  }

  // 7-Pool Quota Table
  const poolsMeta = document.getElementById("pools-meta");
  if (poolsMeta) {
    const totalQuota =
      totals.totalWinnerQuota ?? pools.reduce((sum, p) => sum + (p.winnerQuota || 0), 0);
    const totalEffRem =
      totals.totalEffectiveRemainingQuota ??
      pools.reduce((sum, p) => sum + (p.effectiveRemainingQuota || 0), 0);
    poolsMeta.innerHTML = `
      <span>總組別配額：<strong>${escapeHtml(totalQuota)}</strong></span>
      <span>·</span>
      <span>總實質剩餘配額：<strong>${escapeHtml(totalEffRem)}</strong></span>
    `;
  }

  const poolsTbody = document.getElementById("pools-table-body");
  if (poolsTbody) {
    if (pools.length === 0) {
      poolsTbody.innerHTML = `<tr><td colspan="9" class="empty-state">尚無參加者組別配額資料</td></tr>`;
    } else {
      poolsTbody.innerHTML = pools
        .map(pool => {
          const pct = clampPercent(pool.validWinners, pool.winnerQuota);
          const isFull = pool.remainingQuota <= 0;
          const shortage = Boolean(pool.shortageWarning);
          const statusBadge = shortage
            ? `<span class="badge badge-error">人手不足警示</span>`
            : isFull
              ? `<span class="badge badge-neutral">已滿池</span>`
              : `<span class="badge badge-ok">正常</span>`;

          const meterClass = shortage ? "is-danger" : isFull ? "is-ok" : "";
          const tiersHtml = (pool.allowedTiers || []).map(formatTierBadge).join("");

          return `
            <tr class="${shortage ? "is-shortage" : ""}">
              <td>
                <span class="cell-main">${escapeHtml(pool.pool)}</span>
                ${isFtPool(pool) ? `<span class="ft-chip">FT</span>` : ""}
              </td>
              <td class="mono">${escapeHtml(pool.group)} / ${escapeHtml(pool.role)}</td>
              <td><div class="tier-tags">${tiersHtml}</div></td>
              <td class="num">${escapeHtml(pool.totalParticipants)}</td>
              <td class="num">${escapeHtml(pool.eligibleParticipants)}</td>
              <td class="quota-cell">
                <div class="quota-nums">
                  <span><strong>${escapeHtml(pool.validWinners)}</strong> / ${escapeHtml(pool.winnerQuota)}</span>
                  <span>餘 ${escapeHtml(pool.remainingQuota)}</span>
                </div>
                <div class="meter-track">
                  <div class="meter-fill ${meterClass}" style="width: ${pct}%"></div>
                </div>
                ${
                  shortage
                    ? `<div class="quota-note">實質可用上限僅剩 ${escapeHtml(pool.effectiveRemainingQuota)} 名</div>`
                    : ""
                }
              </td>
              <td class="num">${escapeHtml(pool.voidedCount ?? 0)}</td>
              <td class="num"><strong>${escapeHtml(pool.remainingEligible)}</strong></td>
              <td>${statusBadge}</td>
            </tr>
          `;
        })
        .join("");
    }
  }

  // Health Check Table
  const checks = Array.isArray(health.checks) ? health.checks : [];
  const okCount = checks.filter(c => c.status === "OK").length;
  const warnCount = checks.filter(c => c.status === "WARN").length;
  const errCount = checks.filter(c => c.status === "ERROR").length;

  const healthBadges = document.getElementById("health-summary-badges");
  if (healthBadges) {
    healthBadges.innerHTML = `
      <span class="badge badge-ok">OK ${okCount}</span>
      ${warnCount > 0 ? `<span class="badge badge-warn">WARN ${warnCount}</span>` : ""}
      ${errCount > 0 ? `<span class="badge badge-error">ERROR ${errCount}</span>` : ""}
    `;
  }

  const healthContainer = document.getElementById("health-table-container");
  if (healthContainer) {
    healthContainer.innerHTML = renderHealthChecksTable(checks);
  }
}

function renderPrizeSection() {
  const state = ui.state;
  if (!state) return;

  const orderedPrizes = getOrderedPrizes(state);
  const selectedPrize = orderedPrizes.find(p => p.prizeId === state.selectedPrizeId) || null;

  // Spotlight
  const spotlight = document.getElementById("next-draw-spotlight");
  if (spotlight) {
    const reveal = roundNotice(state);
    if (reveal?.active) {
      spotlight.innerHTML = `
        <div class="next-draw-card">
          <div class="next-draw-info">
            <div class="next-draw-eyebrow">本輪抽獎</div>
            <h3 class="next-draw-title">${escapeHtml(reveal.prize || reveal.code)}</h3>
            <div class="next-draw-meta">${escapeHtml(reveal.detail)} · 完成本輪後再顯示下一獎</div>
          </div>
          <a class="badge badge-teal" href="#mc-round">${escapeHtml(reveal.title)}</a>
        </div>
      `;
    } else if (!selectedPrize || selectedPrize.remaining <= 0) {
      spotlight.innerHTML = `
        <div class="next-draw-card is-done">
          <div class="next-draw-info">
            <div class="next-draw-eyebrow">STAGE STATUS</div>
            <h3 class="next-draw-title">全部獎項已完成抽出</h3>
            <div class="next-draw-meta">如現場有缺席者，於下方稽核清單執行「作廢」後即可重新開放補抽。</div>
          </div>
          <span class="badge badge-ok">全部完成</span>
        </div>
      `;
    } else {
      const isRedraw = Boolean(selectedPrize.isRedraw || selectedPrize.status === "needs_redraw");
      const subSummary = formatPrizeSubItemsSummary(selectedPrize);
      spotlight.innerHTML = `
        <div class="next-draw-card ${isRedraw ? "is-redraw" : ""}">
          <div class="next-draw-info">
            <div class="next-draw-eyebrow">
              <span>下一輪抽出</span>
              ${formatTierBadge(selectedPrize.tier)}
              ${isRedraw ? `<span class="badge badge-warn">補抽輪次</span>` : ""}
            </div>
            <h3 class="next-draw-title">
              ${escapeHtml(getPrizeDisplayLabel(selectedPrize))} · ${escapeHtml(selectedPrize.itemName)}
            </h3>
            <div class="next-draw-meta">
              獎項編號 <span class="mono">${escapeHtml(selectedPrize.prizeId)}</span> ·
              下次開抽 <strong>${escapeHtml(selectedPrize.nextDrawCount)}</strong> 名（尚餘 ${escapeHtml(selectedPrize.remaining)} / ${escapeHtml(selectedPrize.count)} 名，單次標準抽出 ${escapeHtml(selectedPrize.drawCount)} 名）
            </div>
            <div class="next-draw-meta">
              細項獎品 (B)：${
                subSummary.hasSubItems
                  ? `<span class="subitem-pill" title="${escapeHtml(subSummary.title)}">${escapeHtml(subSummary.text)}</span>`
                  : `<span class="cell-muted">（不顯示 B 框）</span>`
              }
            </div>
          </div>
          <span class="badge badge-teal">已選定下一獎</span>
        </div>
      `;
    }
  }

  // Filter counts
  const counts = {
    all: orderedPrizes.length,
    incomplete: orderedPrizes.filter(p => p.remaining > 0).length,
    needs_redraw: orderedPrizes.filter(p => p.status === "needs_redraw").length,
    completed: orderedPrizes.filter(p => p.status === "completed").length
  };

  const filterButtons = document.querySelectorAll("#prize-filter-group [data-prize-filter]");
  const filterLabels = {
    all: `全部 (${counts.all})`,
    incomplete: `未完成 (${counts.incomplete})`,
    needs_redraw: `待補抽 (${counts.needs_redraw})`,
    completed: `已完成 (${counts.completed})`
  };
  filterButtons.forEach(btn => {
    const key = btn.dataset.prizeFilter;
    btn.classList.toggle("is-active", key === ui.prizeFilter);
    if (filterLabels[key]) btn.textContent = filterLabels[key];
  });

  const filtered = orderedPrizes.filter(prize => {
    if (ui.prizeFilter === "incomplete") return prize.remaining > 0;
    if (ui.prizeFilter === "needs_redraw") return prize.status === "needs_redraw";
    if (ui.prizeFilter === "completed") return prize.status === "completed";
    return true;
  });

  const countHint = document.getElementById("prize-count-hint");
  if (countHint) {
    countHint.textContent = `顯示 ${filtered.length} / ${orderedPrizes.length} 個獎項`;
  }

  const tbody = document.getElementById("prizes-table-body");
  if (!tbody) return;

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty-state">目前篩選條件下沒有獎項</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map(prize => {
      const isSelected = prize.prizeId === state.selectedPrizeId && prize.remaining > 0;
      const isRedraw = prize.status === "needs_redraw";
      let actionHtml = `<span class="cell-sub">—</span>`;

      if (isSelected) {
        actionHtml = `<span class="badge badge-teal">★ 下一輪抽出</span>`;
      } else if (prize.remaining > 0) {
        actionHtml = `
          <button
            type="button"
            class="btn ${isRedraw ? "btn-accent" : "btn-secondary"} btn-sm"
            data-action="select-prize"
            ${selectionGuard(state)}
            data-prize-id="${escapeHtml(prize.prizeId)}"
          >
            ${isRedraw ? "切為下一輪補抽" : "設為下一輪"}
          </button>
        `;
      }

      const drawInfo =
        prize.remaining > 0 && prize.nextDrawCount !== prize.drawCount
          ? `${escapeHtml(prize.drawCount)}<span class="cell-sub">下次抽 ${escapeHtml(prize.nextDrawCount)}</span>`
          : `${escapeHtml(prize.drawCount)}`;

      const subSummary = formatPrizeSubItemsSummary(prize);
      const subItemsHtml = subSummary.hasSubItems
        ? `<span class="subitem-summary" title="${escapeHtml(subSummary.title)}">${escapeHtml(subSummary.text)}</span>`
        : `<span class="cell-muted">（不顯示 B 框）</span>`;

      return `
        <tr class="${isSelected ? "is-selected" : ""}">
          <td>
            <span class="cell-main">${escapeHtml(getPrizeDisplayLabel(prize))}</span>
            <span class="cell-sub">順序 #${escapeHtml(prize.orderNumber)}</span>
          </td>
          <td class="mono">${escapeHtml(prize.prizeId)}</td>
          <td><span class="cell-main">${escapeHtml(prize.itemName)}</span></td>
          <td>${subItemsHtml}</td>
          <td>${formatTierBadge(prize.tier)}</td>
          <td class="num">
            <strong>${escapeHtml(prize.validWinners)}</strong> / ${escapeHtml(prize.count)}
            ${
              prize.voidedCount > 0
                ? `<span class="cell-sub">已作廢 ${escapeHtml(prize.voidedCount)}</span>`
                : ""
            }
          </td>
          <td class="num">${drawInfo}</td>
          <td>${formatPrizeStatusBadge(prize)}</td>
          <td>${actionHtml}</td>
        </tr>
      `;
    })
    .join("");
}

function renderRecordsSection() {
  const state = ui.state;
  if (!state) return;

  const rawRecords = Array.isArray(state.records) ? state.records : [];
  const prizeById = new Map(getOrderedPrizes(state).map(p => [p.prizeId, p]));

  const validCount = rawRecords.filter(r => r.status === "VALID").length;
  const voidedCount = rawRecords.filter(r => r.status === "VOIDED").length;

  const filterLabels = {
    all: `全部 (${rawRecords.length})`,
    VALID: `僅有效 VALID (${validCount})`,
    VOIDED: `僅作廢 VOIDED (${voidedCount})`
  };

  document.querySelectorAll("#record-filter-group [data-record-filter]").forEach(btn => {
    const key = btn.dataset.recordFilter;
    btn.classList.toggle("is-active", key === ui.recordFilter);
    if (filterLabels[key]) btn.textContent = filterLabels[key];
  });

  // Backend already returns newest draws first; preserve order with 1-based draw sequence
  const indexed = rawRecords.map((rec, idx) => ({ rec, seq: rawRecords.length - idx }));
  const query = ui.recordQuery.trim().toLowerCase();

  const filtered = indexed.filter(({ rec }) => {
    if (ui.recordFilter !== "all" && rec.status !== ui.recordFilter) {
      return false;
    }
    if (!query) return true;
    const haystack = [
      rec.name,
      rec.ticketNo,
      rec.participantId,
      rec.department,
      rec.itemName,
      rec.subItem,
      rec.label,
      rec.prizeId,
      rec.pool,
      rec.tier
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });

  const tbody = document.getElementById("records-table-body");
  if (!tbody) return;

  if (rawRecords.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty-state">尚未有任何開獎紀錄；待投影舞台抽出後將自動顯示於此。</td></tr>`;
    return;
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty-state">沒有符合篩選或搜尋條件的得獎紀錄</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map(({ rec, seq }) => {
      const isVoided = rec.status === "VOIDED";
      const drawnTime = formatIsoTime(rec.drawnAt);
      const voidedTime = rec.voidedAt ? formatIsoTime(rec.voidedAt) : null;
      const prizeStat = prizeById.get(rec.prizeId);
      const canSelectRedraw =
        isVoided &&
        prizeStat &&
        prizeStat.remaining > 0 &&
        state.selectedPrizeId !== prizeStat.prizeId;

      let actionHtml = "";
      if (!isVoided) {
        actionHtml = `
          <button
            type="button"
            class="btn btn-danger-outline btn-sm"
            data-action="open-void"
            data-record-id="${escapeHtml(rec.recordId)}"
          >
            作廢
          </button>
        `;
      } else if (canSelectRedraw) {
        actionHtml = `
          <button
            type="button"
            class="btn btn-accent btn-sm"
            data-action="select-prize"
            ${selectionGuard(state)}
            data-prize-id="${escapeHtml(rec.prizeId)}"
          >
            切為補抽
          </button>
        `;
      } else {
        actionHtml = `<span class="cell-sub">已作廢</span>`;
      }

      const displayLabel = rec.label || (prizeStat ? getPrizeDisplayLabel(prizeStat) : rec.prizeId);
      const subItemText = String(rec.subItem || "").trim();

      return `
        <tr class="${isVoided ? "is-voided" : ""}">
          <td class="num mono">#${seq}</td>
          <td class="mono" title="${escapeHtml(drawnTime.full)}">
            ${escapeHtml(drawnTime.short)}
            ${
              voidedTime
                ? `<span class="cell-sub" title="${escapeHtml(voidedTime.full)}">作廢 ${escapeHtml(voidedTime.short)}</span>`
                : ""
            }
          </td>
          <td>
            <span class="cell-main">${escapeHtml(rec.itemName)}</span>
            <span class="cell-sub">${escapeHtml(displayLabel)} · ${escapeHtml(rec.prizeId)} ${formatTierBadge(rec.tier)}</span>
          </td>
          <td>
            ${
              subItemText
                ? `<span class="subitem-pill ${isVoided ? "cell-strike" : ""}">${escapeHtml(subItemText)}</span>`
                : `<span class="cell-muted">—</span>`
            }
          </td>
          <td>
            <span class="cell-main cell-strike">${escapeHtml(rec.name)}</span>
            <span class="cell-sub">${escapeHtml(rec.department || "—")}</span>
          </td>
          <td class="mono">
            <span class="cell-strike">${escapeHtml(rec.ticketNo)}</span>
            <span class="cell-sub">${escapeHtml(rec.participantId || "—")}</span>
          </td>
          <td>${escapeHtml(rec.pool)}</td>
          <td>
            ${
              isVoided
                ? `<span class="badge badge-error">VOIDED</span>`
                : `<span class="badge badge-ok">VALID</span>`
            }
          </td>
          <td>${actionHtml}</td>
        </tr>
      `;
    })
    .join("");
}

function renderCsvSectionMeta() {
  const state = ui.state;
  if (!state) return;

  const hasHistory = Boolean(state.hasHistory);
  const ds = state.datasetSummary || {};
  const pools = state.stats?.pools || [];
  const totals = state.stats?.totals || {};

  const historyBanner = document.getElementById("csv-history-banner");
  if (historyBanner) {
    if (hasHistory) {
      historyBanner.innerHTML = `
        <div class="alert-banner is-warning" style="margin-bottom: 14px;">
          <div class="alert-body">
            <div class="alert-title">🔒 已開獎期間防呆保護啟用中</div>
            <div>
              系統已存在抽獎紀錄，<strong>participants.csv</strong> 與 <strong>pool_quotas.csv</strong> 禁止覆蓋套用（須先於頁首執行「重置所有紀錄」後方可更換）；<strong>prizes.csv</strong> 仍允許在不影響既有得獎紀錄的前提下安全微調尚未開抽獎項的主題名稱（A）、細項獎品（B）或標籤。
            </div>
          </div>
        </div>
      `;
    } else {
      historyBanner.innerHTML = "";
    }
  }

  const metaTexts = {
    participants: `目前載入 ${ds.participants ?? totals.totalParticipants ?? 0} 筆（合資格 ${ds.eligible ?? totals.eligibleParticipants ?? 0} 人）`,
    prizes: `目前載入 ${ds.prizes ?? (state.stats?.prizes || []).length} 個獎項（共 ${ds.totalSlots ?? totals.totalPrizeSlots ?? 0} 個名額）`,
    pool_quotas: `目前載入 ${pools.length} 個組別（總配額 ${totals.totalWinnerQuota ?? 0} 名）`,
    awards: `目前載入 ${(state.awards?.sections || []).length} 個頒獎部分（共 ${state.awards?.totalWinners ?? 0} 位得獎人）`
  };

  for (const item of CSV_DATASETS) {
    const metaEl = document.querySelector(`[data-csv-meta="${item.kind}"]`);
    if (metaEl) metaEl.textContent = metaTexts[item.kind] || "";

    const lockEl = document.querySelector(`[data-csv-lock="${item.kind}"]`);
    if (lockEl) {
      if (item.independentFromLottery) {
        lockEl.innerHTML = `<span class="badge badge-teal">獨立名單 · 隨時可熱更新</span>`;
      } else if (hasHistory && item.blockedWhenHistory) {
        lockEl.innerHTML = `<span class="badge badge-error">🔒 已開獎鎖定</span>`;
      } else if (hasHistory && !item.blockedWhenHistory) {
        lockEl.innerHTML = `<span class="badge badge-warn">僅未抽獎項可調</span>`;
      } else {
        lockEl.innerHTML = `<span class="badge badge-ok">可上傳熱更新</span>`;
      }
    }
  }

  updateActiveCsvCardHighlight();
}

function updateActiveCsvCardHighlight() {
  const activeKind = ui.csvPreview?.kind || null;
  document.querySelectorAll("[data-csv-card]").forEach(card => {
    card.classList.toggle("is-active", card.dataset.csvCard === activeKind);
  });
}

function renderCsvValidationPanel() {
  const container = document.getElementById("csv-validation-container");
  if (!container) return;

  const preview = ui.csvPreview;
  if (!preview) {
    container.innerHTML = "";
    return;
  }

  const dataset = CSV_DATASET_MAP.get(preview.kind);
  const kindTitle = dataset ? `${dataset.title}（${dataset.filename}）` : preview.kind;

  if (preview.loading) {
    container.innerHTML = `
      <div class="validation-panel">
        <div class="validation-head">
          <div>
            <h3 class="validation-title">正在解析並檢核：${escapeHtml(preview.fileName)}</h3>
            <div class="validation-meta">目標資料集：${escapeHtml(kindTitle)}</div>
          </div>
          <span class="badge badge-teal">檢核中…</span>
        </div>
        <div class="empty-state">正在向伺服器執行格式解析與健康檢查，請稍候…</div>
      </div>
    `;
    return;
  }

  const res = preview.result || {};
  const blockedByLiveHistory = Boolean(
    ui.state?.hasHistory && dataset?.blockedWhenHistory
  );
  const blockedByHistory = Boolean(res.blockedByHistory || blockedByLiveHistory);
  const parseErrors = Array.isArray(res.parseErrors) ? res.parseErrors : [];
  const health = res.health || null;
  const healthChecks = Array.isArray(health?.checks) ? health.checks : [];
  const previewRows = Array.isArray(res.previewRows) ? res.previewRows : [];
  const previewHeaders =
    Array.isArray(res.previewHeaders) && res.previewHeaders.length > 0
      ? res.previewHeaders
      : previewRows.length > 0 && !Array.isArray(previewRows[0]) && typeof previewRows[0] === "object"
        ? Object.keys(previewRows[0])
        : [];
  const totalRowCount =
    typeof res.totalRowCount === "number" ? res.totalRowCount : previewRows.length;

  const canApply = Boolean(res.ok && !blockedByHistory && !preview.applying);

  const statusBadge = blockedByHistory
    ? `<span class="badge badge-error">已開獎阻擋套用</span>`
    : res.ok
      ? `<span class="badge badge-ok">檢核通過，可套用</span>`
      : `<span class="badge badge-error">檢核未通過，已阻擋套用</span>`;

  const blockedBox = blockedByHistory
    ? `
      <div class="parse-errors-box" role="alert">
        <strong>🔒 已開獎防呆阻擋：無法覆蓋 ${escapeHtml(kindTitle)}</strong>
        <div>${escapeHtml(
          res.error ||
            "目前系統已存在抽獎紀錄，禁止覆蓋參加者名單或組別配額。請先執行頁首「重置所有紀錄」後再重新上傳套用。"
        )}</div>
      </div>
    `
    : "";

  const generalErrorBox =
    !blockedByHistory && res.error && parseErrors.length === 0
      ? `
        <div class="parse-errors-box" role="alert">
          <strong>驗證錯誤</strong>
          <div>${escapeHtml(res.error)}</div>
        </div>
      `
      : "";

  const parseErrorsBox =
    parseErrors.length > 0
      ? `
        <div class="parse-errors-box" role="alert">
          <strong>CSV 解析錯誤（共 ${parseErrors.length} 項）</strong>
          <ul>
            ${parseErrors
              .map(err => {
                const msg = typeof err === "string" ? err : err?.message || JSON.stringify(err);
                return `<li>${escapeHtml(msg)}</li>`;
              })
              .join("")}
          </ul>
        </div>
      `
      : "";

  const healthSection =
    healthChecks.length > 0
      ? `
        <div class="subpanel-head">
          <h4 class="subpanel-title">上傳檢核健康檢查表</h4>
          <div class="subpanel-meta">
            ${
              health?.ok
                ? `<span class="badge badge-ok">全部檢查通過</span>`
                : `<span class="badge badge-error">發現 ${(health?.errors || []).length} 項錯誤</span>`
            }
          </div>
        </div>
        ${renderHealthChecksTable(healthChecks)}
      `
      : "";

  const shownRows = previewRows.slice(0, 20);
  const previewTableSection =
    previewHeaders.length > 0 && shownRows.length > 0
      ? `
        <div class="subpanel-head">
          <h4 class="subpanel-title">資料預覽（前 ${shownRows.length} 列 ／ 共 ${escapeHtml(totalRowCount)} 列）</h4>
        </div>
        <div class="table-wrap is-scrollable" style="max-height: 320px;">
          <table class="data-table">
            <thead>
              <tr>
                <th class="num">#</th>
                ${previewHeaders.map(h => `<th class="mono">${escapeHtml(h)}</th>`).join("")}
              </tr>
            </thead>
            <tbody>
              ${shownRows
                .map((row, rIdx) => {
                  const cells = previewHeaders
                    .map((header, cIdx) => {
                      const val = readPreviewCell(row, header, cIdx);
                      return `<td>${escapeHtml(val)}</td>`;
                    })
                    .join("");
                  return `<tr><td class="num mono">${rIdx + 1}</td>${cells}</tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      `
      : "";

  container.innerHTML = `
    <div class="validation-panel">
      <div class="validation-head">
        <div>
          <h3 class="validation-title">上傳預覽與檢核結果：${escapeHtml(preview.fileName)}</h3>
          <div class="validation-meta">
            目標資料集：${escapeHtml(kindTitle)} · 共偵測 ${escapeHtml(totalRowCount)} 列資料
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          ${statusBadge}
          <button type="button" class="btn btn-secondary btn-sm" data-action="clear-csv">
            清除預覽
          </button>
        </div>
      </div>

      ${blockedBox}
      ${generalErrorBox}
      ${parseErrorsBox}
      ${healthSection}
      ${previewTableSection}

      <div class="validation-actions">
        <button
          type="button"
          class="btn btn-primary"
          data-action="apply-csv"
          ${canApply ? "" : "disabled"}
        >
          ${preview.applying ? "正在寫入並熱重載…" : "套用並即時生效"}
        </button>
        <span class="panel-subtitle" style="margin:0;">
          ${
            canApply
              ? "檢核已通過：點擊後將寫入磁碟並即時熱重載伺服器資料，無須重啟伺服器。"
              : "僅於所有檢核通過且未受已開獎保護阻擋時方可套用；既有伺服器資料目前不受影響。"
          }
        </span>
      </div>
    </div>
  `;
}

function renderLiveStageBanner() {
  const container = document.getElementById("live-stage-banner");
  if (!container || !ui.state) return;

  const state = ui.state;
  const isAward = state.stageMode === "award" && state.awards?.active;
  const award = state.awards?.active;
  const nextPrize = (state.stats?.prizes || []).find(p => p.prizeId === state.selectedPrizeId);
  const video = state.videos?.active || {};
  const tel = state.videos?.telemetry || {};

  const reveal = roundNotice(state);
  const stageSummary = reveal?.active
    ? `
      <span class="live-chip is-lottery">${escapeHtml(reveal.title)}</span>
      <strong>${escapeHtml(reveal.prize || "本輪抽獎")}</strong>
      <span class="live-sub">${escapeHtml(reveal.detail)}</span>
    `
    : isAward
    ? `
      <span class="live-chip is-award">頒獎進行中</span>
      <strong>${escapeHtml(award.title)}</strong>
      <span class="live-sub">${award.step === "cover" ? "標題封面頁" : `名單第 ${award.page + 1} / ${award.totalPages} 頁`}</span>
    `
    : `
      <span class="live-chip is-lottery">抽獎待機中</span>
      <strong>${nextPrize ? escapeHtml(nextPrize.itemName) : "全部獎項已完成"}</strong>
      ${nextPrize ? `<span class="live-sub">${escapeHtml(getPrizeDisplayLabel(nextPrize))} · 待抽 ${nextPrize.nextDrawCount} 名</span>` : ""}
    `;

  const videoSummary = video.active
    ? `
      <span class="live-chip is-video">${escapeHtml(formatVideoStatusLabel(video.status, video.active))}</span>
      <strong>${escapeHtml(video.title || video.filename)}</strong>
      <span class="live-sub">${video.mode === "corner" ? `小角落（${formatCornerLabel(video.corner)}）` : "居中全屏"} · <span id="banner-video-time" class="mono">${formatMediaTime(tel.currentTime)} / ${formatMediaTime(tel.duration)}</span></span>
    `
    : `
      <span class="live-chip is-idle">影片待命</span>
      <span class="live-sub">目前無疊加影片（清單共 ${(state.videos?.items || []).length} 支）</span>
    `;

  container.innerHTML = `
    <div class="live-banner-slot">
      <div class="live-banner-label">大屏幕底層畫面</div>
      <div class="live-banner-main">${stageSummary}</div>
      <div class="live-banner-actions">
        ${
          reveal?.active
            ? `<a class="btn btn-secondary btn-sm" href="#mc-round">核對本輪</a>`
            : isAward
              ? `<button type="button" class="btn btn-primary btn-sm" data-action="award-exit">返回抽獎舞台</button>`
              : `<a class="btn btn-secondary btn-sm" href="#awards">切入頒獎 ↓</a>`
        }
      </div>
    </div>
    <div class="live-banner-slot">
      <div class="live-banner-label">上層無縫影片疊加</div>
      <div class="live-banner-main">${videoSummary}</div>
      <div class="live-banner-actions">
        ${
          video.active
            ? `
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-action="video-cmd"
                data-cmd="config"
                data-mode="${video.mode === "corner" ? "fullscreen" : "corner"}"
              >${video.mode === "corner" ? "切為全屏" : "切為小角落"}</button>
              <button type="button" class="btn btn-danger btn-sm" data-action="video-cmd" data-cmd="stop">停止影片</button>
            `
            : `<a class="btn btn-secondary btn-sm" href="#videos">影片播控 ↓</a>`
        }
      </div>
    </div>
  `;
}

function renderAwardsSection() {
  const state = ui.state;
  if (!state) return;

  const spotlight = document.getElementById("award-active-spotlight");
  const presenterToolbar = document.getElementById("award-presenter-toolbar");
  const tbody = document.getElementById("awards-table-body");
  const awardsData = state.awards || {};
  const sections = Array.isArray(awardsData.sections) ? awardsData.sections : [];
  const activeAward = state.stageMode === "award" ? awardsData.active : null;
  const videoActive = Boolean(state.videos?.active?.active);
  const av = state.avatar || {};
  const cov = av.cacheCoverage || {};
  const presenterMode = av.awardPresenterMode === "video" ? "video" : "aimc";

  if (presenterToolbar) {
    presenterToolbar.innerHTML = `
      <div class="award-presenter-bar">
        <div class="deck-group">
          <span class="deck-group-label">頒獎預設主持方式（切換影片時 AI MC 自動靜音避讓）</span>
          <div class="seg-group">
            <button type="button" class="seg-btn ${presenterMode === "aimc" ? "is-active" : ""}" data-action="avatar-cmd" data-cmd="set-award-presenter" data-presenter-mode="aimc">
              🍙 AI MC 自動唸名＋高亮飯糰（預設）
            </button>
            <button type="button" class="seg-btn ${presenterMode === "video" ? "is-active" : ""}" data-action="avatar-cmd" data-cmd="set-award-presenter" data-presenter-mode="video">
              🎬 備援關聯影片播控
            </button>
          </div>
        </div>
        <div class="award-cache-status">
          <span class="badge ${cov.allAwardsReady ? "badge-ok" : "badge-warn"}">
            ${cov.invalidAwards ? "⚠ 頒獎名單有誤，待修正再核音" :
              `${cov.allAwardsReady ? "✓" : "⚠"} 頒獎本地語音快取：${cov.readyAwards ?? 0} / ${cov.awardExpected ?? 0} 句就緒`}
          </span>
          ${
            state.director?.offline
              ? `<button type="button" class="btn btn-secondary btn-xs" data-direct="refresh-pack">重新核對音庫</button>`
              : `<button type="button" class="btn btn-secondary btn-xs" data-action="avatar-prebake" data-all-voices="false">重新檢查／補齊快取</button>`
          }
        </div>
      </div>
    `;
  }

  if (spotlight) {
    if (activeAward) {
      const activeHl = Number.isInteger(av.activeAwardHighlightIndex) ? av.activeAwardHighlightIndex : -1;
      const currentIdx = sections.findIndex(sec => sec.sectionId === activeAward.sectionId);
      const nextSection = currentIdx >= 0 && currentIdx + 1 < sections.length ? sections[currentIdx + 1] : null;
      const winnerChips =
        activeAward.step === "winners" && Array.isArray(activeAward.winners) && activeAward.winners.length > 0
          ? `<div class="award-preview-chips">${activeAward.winners
              .map(
                (w, idx) =>
                  `<span class="award-winner-chip ${idx === activeHl ? "is-speaking-chip" : ""}"><span data-voice-icon ${idx === activeHl ? "" : "hidden"}>🔊 </span>${escapeHtml(w.name)}${w.department ? ` <small>${escapeHtml(w.department)}</small>` : ""}</span>`
              )
              .join("")}</div>`
          : `<div class="panel-subtitle" style="margin:6px 0 0;">目前大屏幕正顯示「獎項標題封面頁」（共 ${activeAward.totalWinners} 位得獎人，分 ${activeAward.totalPages} 頁）。準備好時請點擊「揭曉名單」。</div>`;

      spotlight.innerHTML = `
        <div class="spotlight-card is-award-live">
          <div class="spotlight-main">
            <div class="spotlight-kicker">
              LIVE ON STAGE · 大屏幕頒獎進行中
              <span class="badge badge-teal">${activeAward.step === "cover" ? "標題封面頁" : `名單第 ${activeAward.page + 1} / ${activeAward.totalPages} 頁`}</span>
            </div>
            <div class="spotlight-title">${escapeHtml(activeAward.title)}</div>
            ${activeAward.subtitle ? `<div class="spotlight-meta">${escapeHtml(activeAward.subtitle)}</div>` : ""}
            ${winnerChips}
          </div>
          <div class="award-live-controls">
            ${
              activeAward.step === "cover"
                ? `<button type="button" class="btn btn-primary" data-action="award-nav" data-nav-action="reveal">揭曉名單（第 1 頁）</button>`
                : `
                  <button type="button" class="btn btn-secondary btn-sm" data-action="award-nav" data-nav-action="cover">回到標題封面</button>
                  <button type="button" class="btn btn-secondary btn-sm" data-action="award-nav" data-nav-action="prev" ${activeAward.hasPrev ? "" : "disabled"}>◀ 上一頁</button>
                  <button type="button" class="btn btn-primary btn-sm" data-action="award-nav" data-nav-action="next" ${activeAward.hasNext ? "" : "disabled"}>下一頁 ▶</button>
                `
            }
            ${
              nextSection
                ? `<button type="button" id="btn-next-award-section" class="btn btn-primary btn-sm" data-action="award-present" data-section-id="${escapeHtml(nextSection.sectionId)}" data-skip-cover="false" title="切至：${escapeHtml(nextSection.title)}">下一頒獎部分（${escapeHtml(nextSection.title)}）⏭</button>`
                : ""
            }
            <button type="button" class="btn btn-accent btn-sm" data-action="award-exit" data-stop-video="false">結束頒獎 → 回抽獎舞台</button>
            ${
              videoActive
                ? `<button type="button" class="btn btn-secondary btn-sm" data-action="award-exit" data-stop-video="true">結束頒獎並停播影片</button>`
                : ""
            }
          </div>
        </div>
      `;
    } else {
      const nextUnpresented = sections.find(sec => !sec.presented) || null;
      spotlight.innerHTML = `
        <div class="spotlight-card is-award-standby">
          <div class="spotlight-main">
            <div class="spotlight-kicker">STAGE STANDBY · 目前大屏幕位於抽獎舞台</div>
            <div class="spotlight-meta">點擊下方任一頒獎部分的「顯示標題封面」或「直接顯示名單」即可無縫切入；頒獎結束一鍵即可接續原本的抽獎輪次。</div>
          </div>
          ${
            nextUnpresented
              ? `<div class="award-live-controls"><button type="button" id="btn-next-award-section" class="btn btn-primary btn-sm" data-action="award-present" data-section-id="${escapeHtml(nextUnpresented.sectionId)}" data-skip-cover="false">下一頒獎部分（${escapeHtml(nextUnpresented.title)}）⏭</button></div>`
              : ""
          }
        </div>
      `;
    }
  }

  if (!tbody) return;
  if (sections.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" class="empty-state">
          尚未載入任何頒獎名單。請到下方 <a href="#csv-manager">CSV 管理區</a> 下載 <code class="mono">awards.csv</code> 範本並上傳固定得獎名單。
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = sections
    .map(sec => {
      const statusBadge = sec.isActive
        ? `<span class="badge badge-teal">大屏幕顯示中</span>`
        : sec.presented
          ? `<span class="badge badge-ok">已頒發</span>`
          : `<span class="badge badge-neutral">未頒發</span>`;

      const videoCell = sec.videoFile
        ? sec.videoAvailable
          ? `<span class="badge badge-ok mono" title="${escapeHtml(sec.videoFile)}">🎬 ${escapeHtml(sec.videoFile)}</span>`
          : `<span class="badge badge-warn mono" title="尚未在 server/data/videos/ 找到此影片">⚠ 缺檔：${escapeHtml(sec.videoFile)}</span>`
        : `<span class="muted">—</span>`;

      const linkedBtn =
        sec.videoFile && sec.videoAvailable
          ? `<button type="button" class="btn btn-accent btn-sm" data-action="award-present-video" data-section-id="${escapeHtml(sec.sectionId)}">揭曉＋播角落片</button>`
          : "";

      return `
        <tr class="${sec.isActive ? "is-row-active" : ""}">
          <td class="mono">${escapeHtml(sec.sectionId)}</td>
          <td>
            <strong>${escapeHtml(sec.title)}</strong>
            ${sec.subtitle ? `<div class="cell-sub">${escapeHtml(sec.subtitle)}</div>` : ""}
          </td>
          <td class="num mono">${sec.totalWinners} 人 / ${sec.totalPages} 頁<div class="cell-sub">每頁 ${sec.perPage} 人</div></td>
          <td>${videoCell}</td>
          <td>${statusBadge}</td>
          <td>
            <div class="row-action-group">
              <button type="button" class="btn btn-secondary btn-sm" data-action="award-present" data-section-id="${escapeHtml(sec.sectionId)}" data-skip-cover="false">顯示封面</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="award-present" data-section-id="${escapeHtml(sec.sectionId)}" data-skip-cover="true">按預設揭曉</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="award-present" data-section-id="${escapeHtml(sec.sectionId)}" data-skip-cover="true" data-display-only="true">只顯示名單</button>
              ${linkedBtn}
            </div>
          </td>
        </tr>
      `;
    })
    .join("");
}

function renderVideosSection({ skipTable = false } = {}) {
  const state = ui.state;
  if (!state) return;

  const deck = document.getElementById("video-transport-deck");
  const metaEl = document.getElementById("videos-playlist-meta");
  const tbody = document.getElementById("videos-table-body");
  const videosData = state.videos || {};
  const items = Array.isArray(videosData.items) ? videosData.items : [];
  const active = videosData.active || {};
  const tel = videosData.telemetry || {};
  const hasItems = items.length > 0;
  const duration = Number(tel.duration) > 0 ? Number(tel.duration) : 0;
  const currentTime = Math.min(duration || Number(tel.currentTime) || 0, Number(tel.currentTime) || 0);
  const volPct = Math.round((Number.isFinite(active.volume) ? active.volume : 1) * 100);

  if (deck) {
    const isPlaying = Boolean(active.active && active.status === "playing");
    const mode = active.mode === "corner" ? "corner" : "fullscreen";
    const corner = active.corner || "bottom-right";
    const cornerSize = active.cornerSize || "md";
    const endBehavior = active.endBehavior || "auto-hide";

    ui.isSeeking = false;
    deck.innerHTML = `
      <div class="video-deck-top">
        <div class="video-now-playing">
          <div class="video-now-title">
            <span class="badge ${active.active ? "badge-teal" : "badge-neutral"}" id="video-status-badge">${escapeHtml(formatVideoStatusLabel(active.status, active.active))}</span>
            <strong>${escapeHtml(active.title || active.filename || (hasItems ? "尚未選擇影片（按播放將從第 1 支開始）" : "尚無影片檔案"))}</strong>
          </div>
          <div class="video-seek-row">
            <span id="video-time-current" class="mono">${formatMediaTime(currentTime)}</span>
            <input
              type="range"
              id="video-seek-range"
              class="video-range"
              min="0"
              max="${duration > 0 ? duration.toFixed(2) : 100}"
              step="0.2"
              value="${duration > 0 ? currentTime.toFixed(2) : 0}"
              ${active.active && duration > 0 ? "" : "disabled"}
              aria-label="影片播放進度"
            />
            <span id="video-time-duration" class="mono">${formatMediaTime(duration)}</span>
          </div>
        </div>

        <div class="video-transport-btns">
          <button type="button" class="btn btn-secondary btn-sm" data-action="video-cmd" data-cmd="prev" ${hasItems ? "" : "disabled"}>⏮ 上一支</button>
          <button type="button" class="btn btn-primary" data-action="video-cmd" data-cmd="${isPlaying ? "pause" : "play"}" ${hasItems ? "" : "disabled"}>${isPlaying ? "⏸ 暫停" : "▶ 播放"}</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="video-cmd" data-cmd="stop" ${active.active ? "" : "disabled"}>⏹ 停止</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="video-cmd" data-cmd="next" ${hasItems ? "" : "disabled"}>⏭ 下一支</button>
          <button
            type="button"
            class="btn btn-sm ${active.loop ? "btn-accent" : "btn-secondary"}"
            data-action="video-cmd"
            data-cmd="config"
            data-loop="${active.loop ? "false" : "true"}"
          >🔁 循環：${active.loop ? "開" : "關"}</button>
        </div>
      </div>

      <div class="video-deck-controls">
        <div class="deck-group">
          <span class="deck-group-label">畫面位置（播中無縫切換）</span>
          <div class="seg-group">
            <button type="button" class="seg-btn ${mode === "fullscreen" ? "is-active" : ""}" data-action="video-cmd" data-cmd="config" data-mode="fullscreen">居中全屏</button>
            <button type="button" class="seg-btn ${mode === "corner" ? "is-active" : ""}" data-action="video-cmd" data-cmd="config" data-mode="corner">小角落 (PiP)</button>
          </div>
        </div>

        <div class="deck-group">
          <span class="deck-group-label">小角落方位</span>
          <div class="seg-group">
            ${[
              ["top-left", "左上"],
              ["top-right", "右上"],
              ["bottom-left", "左下"],
              ["bottom-right", "右下"]
            ]
              .map(
                ([val, label]) =>
                  `<button type="button" class="seg-btn ${corner === val ? "is-active" : ""}" data-action="video-cmd" data-cmd="config" data-corner="${val}">${label}</button>`
              )
              .join("")}
          </div>
        </div>

        <div class="deck-group">
          <span class="deck-group-label">小角落尺寸</span>
          <div class="seg-group">
            ${[
              ["sm", "小"],
              ["md", "中"],
              ["lg", "大"]
            ]
              .map(
                ([val, label]) =>
                  `<button type="button" class="seg-btn ${cornerSize === val ? "is-active" : ""}" data-action="video-cmd" data-cmd="config" data-corner-size="${val}">${label}</button>`
              )
              .join("")}
          </div>
        </div>

        <div class="deck-group">
          <span class="deck-group-label">非循環播畢動作</span>
          <div class="seg-group">
            <button type="button" class="seg-btn ${endBehavior === "auto-hide" ? "is-active" : ""}" data-action="video-cmd" data-cmd="config" data-end-behavior="auto-hide">自動淡出</button>
            <button type="button" class="seg-btn ${endBehavior === "hold-frame" ? "is-active" : ""}" data-action="video-cmd" data-cmd="config" data-end-behavior="hold-frame">停留末幀</button>
          </div>
        </div>

        <div class="deck-group deck-volume-group">
          <span class="deck-group-label">音訊控制</span>
          <div class="volume-control-inline">
            <button
              type="button"
              class="btn btn-sm ${active.muted ? "btn-danger" : "btn-secondary"}"
              data-action="video-cmd"
              data-cmd="config"
              data-muted="${active.muted ? "false" : "true"}"
            >${active.muted ? "🔇 已靜音" : "🔊 有聲"}</button>
            <input
              type="range"
              id="video-volume-range"
              class="video-volume-range"
              min="0"
              max="100"
              step="5"
              value="${active.muted ? 0 : volPct}"
              aria-label="音量大小"
            />
            <span id="video-volume-label" class="mono">${active.muted ? "0%" : `${volPct}%`}</span>
          </div>
        </div>
      </div>
    `;
  }

  if (metaEl) {
    metaEl.textContent = `共 ${items.length} 支影片（修改標題、順序與預設模式會自動儲存）`;
  }

  if (skipTable || !tbody) return;
  if (items.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="6" class="empty-state">
          目前 <code class="mono">server/data/videos/</code> 尚無影片檔。請點擊上方「上傳影片檔」或直接將 MP4 / WebM 放入資料夾即可自動偵測。
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = items
    .map((item, idx) => {
      const isCurrent = active.active && active.filename === item.filename;
      return `
        <tr class="${isCurrent ? "is-row-active" : ""}">
          <td>
            <div class="order-btns">
              <span class="mono order-num">${idx + 1}</span>
              <button type="button" class="btn btn-secondary btn-xs" data-action="video-move" data-filename="${escapeHtml(item.filename)}" data-dir="-1" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
              <button type="button" class="btn btn-secondary btn-xs" data-action="video-move" data-filename="${escapeHtml(item.filename)}" data-dir="1" ${idx === items.length - 1 ? "disabled" : ""} title="下移">↓</button>
            </div>
          </td>
          <td>
            <input
              type="text"
              class="inline-input"
              value="${escapeHtml(item.title)}"
              data-playlist-field="title"
              data-filename="${escapeHtml(item.filename)}"
              aria-label="影片顯示名稱"
            />
            <div class="cell-sub mono">${escapeHtml(item.filename)} · ${formatFileSize(item.sizeBytes)}</div>
          </td>
          <td>
            <select class="inline-select" data-playlist-field="defaultMode" data-filename="${escapeHtml(item.filename)}" aria-label="預設顯示模式">
              <option value="fullscreen" ${item.defaultMode === "fullscreen" ? "selected" : ""}>居中全屏</option>
              <option value="corner" ${item.defaultMode === "corner" ? "selected" : ""}>小角落</option>
            </select>
          </td>
          <td>
            <label class="inline-check">
              <input type="checkbox" data-playlist-field="defaultLoop" data-filename="${escapeHtml(item.filename)}" ${item.defaultLoop ? "checked" : ""} />
              <span>循環</span>
            </label>
          </td>
          <td>
            <select class="inline-select" data-playlist-field="defaultEndBehavior" data-filename="${escapeHtml(item.filename)}" aria-label="預設播畢行為">
              <option value="auto-hide" ${item.defaultEndBehavior === "auto-hide" ? "selected" : ""}>自動淡出</option>
              <option value="hold-frame" ${item.defaultEndBehavior === "hold-frame" ? "selected" : ""}>停留末幀</option>
            </select>
          </td>
          <td>
            <div class="row-action-group">
              <button type="button" class="btn btn-primary btn-sm" data-action="video-cmd" data-cmd="load-play" data-filename="${escapeHtml(item.filename)}" data-mode="fullscreen">全屏播</button>
              <button type="button" class="btn btn-accent btn-sm" data-action="video-cmd" data-cmd="load-play" data-filename="${escapeHtml(item.filename)}" data-mode="corner">角落播</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="video-delete" data-filename="${escapeHtml(item.filename)}">刪除</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");
}

function syncFacialControls() {
  const av = ui.state?.avatar;
  document.querySelectorAll("select[data-facial-channel]").forEach(select => {
    const value = av?.[select.dataset.facialChannel] ?? "";
    if (select.value !== value) select.value = value;
  });
}

function renderAimcSection() {
  const container = document.getElementById("aimc-director-body");
  if (!container || !ui.state) return;

  const av = ui.state.avatar || {};
  const health = av.live2dHealth || {};
  const soundboard = Array.isArray(av.soundboard) ? av.soundboard : [];
  const cov = av.cacheCoverage || {};
  const enabled = Boolean(av.enabled);
  const currentSlot = av.mode === "manual" && av.slotOverride ? av.slotOverride : "auto";



  const slotButtons = [
    { key: "auto", label: "AUTO 自動跟隨" },
    { key: "standby", label: "店前迎賓位" },
    { key: "corner-right", label: "右下角標" },
    { key: "corner-left", label: "左下角標" },
    { key: "hidden", label: "暫時隱藏" }
  ]
    .map(
      s =>
        `<button type="button" class="seg-btn ${currentSlot === s.key ? "is-active" : ""}" data-action="avatar-cmd" data-cmd="set-slot" data-slot-override="${s.key}">${escapeHtml(s.label)}</button>`
    )
    .join("");

  const renderHotkeyList = list =>
    list
      .map(b => {
        const propsAttr = b.props
          ? `data-props="${escapeHtml(b.props)}"`
          : b.prop
            ? `data-prop="${escapeHtml(b.prop)}"`
            : b.clearProps === true ? `data-clear-props="true"` : "";
        const motionAttr = b.motion ? `data-motion="${escapeHtml(b.motion)}"` : "";
        return `<button type="button" class="btn btn-secondary btn-sm" data-action="avatar-cmd" data-cmd="set-expression" data-expression="${escapeHtml(b.expr)}" ${propsAttr} ${motionAttr}>${b.label}${b.key ? ` <kbd>⇧ ${b.key}</kbd>` : ""}</button>`;
      })
      .join("");

  const poseButtons = renderHotkeyList([
    { ...REACTIONS.listening, motion: "listening" },
    { label: "期待揭曉", expr: "starry", motion: "anticipation" },
    { ...REACTIONS.introduce, motion: "introduce" },
    { ...REACTIONS.name_nod, motion: "name_nod" },
    { label: "祝賀收勢", expr: "happy", motion: "congrats_bow" },
    { ...REACTIONS.photo, motion: "photo" },
    { label: "🎤 主持標配", expr: "happy", props: "arm_R,arm_L,headdress_top_hat" },
    { label: "😌 雙手待機", expr: "default", props: "arm_R_idle,arm_L_idle,headdress_top_hat" },
    { label: "🙌 雙手歡呼", expr: "starry", props: "arm_R_cheer,arm_L_cheer", motion: "double_cheer" },
    { label: "👍 雙手比讚", expr: "happy", props: "arm_R_thumbsup,arm_L_thumbsup" },
    { label: "🫰 手指比心", expr: "heart_eyes", props: "arm_R,arm_L_finger_heart" },
    { label: "❤️ 雙手捧心", expr: "heart_eyes", props: "arm_both_heart,prop_floating_hearts_notes" },
    { label: "🫶 空心大比心", expr: "heart_eyes", props: "arm_both_heart_hollow,prop_floating_hearts_notes" },
    { label: "💖 閃耀大比心", expr: "heart_eyes", props: "arm_both_heart_glow,prop_floating_hearts_notes" },
    { label: "🍙 華御結三角", expr: "starry", props: "arm_both_onigiri" },
    { label: "🎩 脫帽鞠躬", expr: "happy", props: "arm_R,arm_L,headdress_top_hat", motion: "hat_tip_bow" },
    { label: "💃 Q彈律動舞", expr: "happy", props: "arm_R_cheer,arm_L_cheer", motion: "dance_groove" }
  ]);

  const exprButtons = renderHotkeyList([
    { label: "自然表情", expr: "default" },
    { label: "😪 困倦打呵欠", expr: "sleepy" },
    { label: "害羞嘟嘴", expr: "pout" },
    { label: "專注", expr: "focused" },
    { label: "得意", expr: "smug" },
    { label: "😊 開心大笑", expr: "happy" },
    { label: "😉 俏皮眨眼", expr: "wink" },
    { label: "🤩 發光金星眼", expr: "starry" },
    { label: "😳 驚嚇大白眼", expr: "shocked", prop: "prop_void_sweat", motion: "void_shrug" },
    { label: "😭 哭哭瀑布淚", expr: "cry", props: "arm_R_idle,arm_L_idle" },
    { label: "😍 粉紅愛心眼", expr: "heart_eyes", prop: "prop_floating_hearts_notes" },
    { label: "🤑 金幣錢錢眼", expr: "money_eyes" },
    { label: "🤤 開飯吃貨", expr: "feast_happy", prop: "prop_feast_rice_chopsticks" },
    { label: "😌 吃飽滿足", expr: "feast_full", props: "arm_R_idle,arm_L,prop_full_tea_cup" }
  ]);

  const propButtons = renderHotkeyList([
    { label: "🍙 金箔飯糰", expr: "happy", prop: "prop_golden_onigiri" },
    { label: "🏆 迷你金獎盃", expr: "starry", prop: "prop_trophy" },
    { label: "🪭 祭典應援扇", expr: "starry", prop: "prop_matsuri_fan" },
    { label: "✨ 雙支應援棒", expr: "starry", prop: "prop_cheer_glowstick" },
    { label: "🔴🟡 雙棒打Call", expr: "starry", props: "prop_glowstick_R,prop_glowstick_L,prop_headband_ganbatte", motion: "dance_groove" },
    { label: "🎌 必勝頭帶", expr: "happy", prop: "prop_headband_ganbatte" },
    { label: "🥢 拿筷子吃飯", expr: "feast_happy", prop: "prop_feast_bowl_plain", motion: "feast_chew" },
    { label: "🍙 華御結御結", expr: "feast_happy", prop: "prop_hana_onigiri_snack" },
    { label: "🎉 派對拉炮", expr: "happy", prop: "prop_party_popper" },
    { label: "🕶️ 派對墨鏡", expr: "smug", prop: "prop_party_shades" },
    { label: "🧹 清空道具", expr: "default", clearProps: true }
  ]);

  const soundboardHtml = soundboard
    .map(
      p =>
        `<button type="button" class="btn btn-accent btn-sm" data-action="avatar-speak-preset" data-preset-id="${escapeHtml(p.id)}" title="${escapeHtml(p.text)}">🔊 ${escapeHtml(p.label)}${Object.hasOwn(SPEECH_KEYS,p.id) ? ` <kbd>⇧ ${SPEECH_KEYS[p.id]}</kbd>` : ""}</button>`
    )
    .join("");

  let studioEndpointLabel = ":5173";
  try {
    const parsedStudioUrl = new URL(health.studioUrl || "http://127.0.0.1:5173");
    if (parsedStudioUrl.port) {
      studioEndpointLabel = `:${parsedStudioUrl.port}`;
    } else if (parsedStudioUrl.host) {
      studioEndpointLabel = parsedStudioUrl.host;
    }
  } catch (_) {
    studioEndpointLabel = ":5173";
  }

  const header = `
      <div class="video-deck-top">
        <div class="video-now-playing">
          <div class="video-now-title">
            <span class="badge ${!enabled ? "badge-warn" : health.online ? "badge-ok" : "badge-neutral"}">
              ${!enabled ? "已手動隱藏 (PANIC HIDE)" : health.online ? `Live2D 引擎在線 (${escapeHtml(studioEndpointLabel)})` : "Studio 未連線，請核對備援模式"}
            </span>
            ${av.suppressedByVideo ? `<span class="badge badge-teal">🎬 目前正自動避讓影片播放</span>` : ""}
            <span class="badge ${cov.allReady ? "badge-ok" : "badge-warn"}">
              ${cov.invalidAwards ? "頒獎名單待修正，無法核對全場語音" : `全場語音快取：${cov.readyTotal ?? 0} / ${cov.totalExpected ?? 0} 句`}
            </span>
            <span id="aimc-current-cue" class="badge badge-teal" ${av.speakingText ? "" : "hidden"}>${av.speakingText ? "🔊 正在播報　" + escapeHtml(av.speakingText) : ""}</span>
          </div>
          <div class="cell-sub">
            ${ui.state.director?.studioDisabled ? "本場未啟用 Studio" : "Studio　" + escapeHtml(health.studioUrl || "http://127.0.0.1:5173")}　·　啟動演出用 <code class="mono">.\\start-show.ps1</code>
          </div>
        </div>
        <div class="video-transport-btns">
          <button
            type="button"
            class="btn btn-sm ${av.lotteryVoiceMuted ? "btn-secondary" : "btn-primary"}"
            data-action="avatar-cmd"
            data-cmd="set-lottery-mute"
            data-muted="${av.lotteryVoiceMuted ? "false" : "true"}"
          >
            ${av.lotteryVoiceMuted ? "🔇 抽獎氣氛語音：已靜音（僅頒獎唸名）" : "🔊 抽獎氣氛語音：開啟（不唸人名）"}
          </button>
        </div>
      </div>

      <div class="video-deck-controls">

        <div class="deck-group">
          <span class="deck-group-label">舞台站位調度</span>
          <div class="seg-group">${slotButtons}</div>
        </div>
      </div>

  `;
  // Keep the hotkeys and native select nodes mounted during structural refreshes.
  const deck = container.querySelector(".aimc-deck");
  if (deck) {
    deck.classList.toggle("is-aimc-disabled", !enabled);
    deck.querySelector(".aimc-header").innerHTML = header;
    deck.querySelector(".aimc-soundboard").innerHTML = soundboardHtml;
    return;
  }
  const options = values => Object.entries({ "": "跟隨預設", normal: "正常", ...values })
    .map(([value, label]) => `<option value="${value}">${label}</option>`).join("");
  const eyes = options({ closed: "閉眼 Wink", starry: "星芒", heart: "愛心", surprised: "大白眼", cry: "瀑布淚", money: "金幣" });
  const mouths = options({ smile: "微笑", open: "大笑張嘴", pout: "害羞嘟嘴", yawn: "打呵欠", cry_wavy: "委屈波浪", feast_drool: "吃貨流口水" });
  container.innerHTML = `
    <div class="video-deck aimc-deck ${!enabled ? "is-aimc-disabled" : ""}">
      <div class="aimc-header">${header}</div>
      <div class="aimc-hotkeys-grid">
        <div class="deck-group">
          <span class="deck-group-label">姿勢、招牌手勢與活體律動（含脫帽／跳舞）</span>
          <div class="row-action-group">${poseButtons}</div>
        </div>
        <div class="deck-group">
          <span class="deck-group-label">戲劇化 3D 表情組</span>
          <div class="row-action-group">${exprButtons}</div>
          <span class="deck-group-label">表情自由組合（左眼 × 右眼 × 嘴巴）</span>
          <div class="aimc-facial">
            <label>左眼<select id="aimc-left-eye" data-facial-channel="leftEye">${eyes}</select></label>
            <label>右眼<select id="aimc-right-eye" data-facial-channel="rightEye">${eyes}</select></label>
            <label>嘴巴<select id="aimc-mouth" data-facial-channel="mouth">${mouths}</select></label>
            <button type="button" class="btn btn-secondary btn-sm" id="aimc-facial-reset" data-action="reset-facial">重設臉部組合</button>
          </div>
        </div>
        <div class="deck-group">
          <span class="deck-group-label">開獎・應援・開飯吃飽・派對 3D 道具組</span>
          <div class="row-action-group">${propButtons}</div>
        </div>
        <div class="deck-group">
          <span class="deck-group-label">本機快捷聲卡</span>
          <div class="row-action-group aimc-soundboard">${soundboardHtml}</div>
        </div>
      </div>
    </div>
  `;
}

function renderLiveDock() {
  const dock = document.getElementById("live-dock");
  if (!dock || !ui.state) return;

  const state = ui.state;
  const isAward = state.stageMode === "award" && state.awards?.active;
  const award = state.awards?.active;
  const video = state.videos?.active || {};
  const tel = state.videos?.telemetry || {};
  const hasVideos = (state.videos?.items || []).length > 0;
  const isPlaying = Boolean(video.active && video.status === "playing");

  const reveal = roundNotice(state);
  const stageLabel = reveal?.active
    ? [reveal.title, reveal.code].join(" · ")
    : isAward
      ? `${award.title} · ${award.step === "cover" ? "封面" : `${award.page + 1}/${award.totalPages}頁`}`
      : "抽獎待機中";
  dock.hidden = false;
  dock.innerHTML = `
    <div class="live-dock-inner">
      <div class="dock-cluster dock-stage-cluster">
        <span class="live-chip ${isAward ? "is-award" : "is-lottery"}">${isAward ? "頒獎中" : "抽獎舞台"}</span>
        <span class="dock-label" title="${escapeHtml(stageLabel)}">${escapeHtml(stageLabel)}</span>
        ${
          isAward
            ? `
              <button type="button" class="btn btn-secondary btn-xs" data-action="award-nav" data-nav-action="${award.step === "cover" ? "reveal" : "prev"}" ${award.step === "cover" || award.hasPrev ? "" : "disabled"}>${award.step === "cover" ? "揭曉" : "◀"}</button>
              ${award.step === "winners" ? `<button type="button" class="btn btn-secondary btn-xs" data-action="award-nav" data-nav-action="next" ${award.hasNext ? "" : "disabled"}>▶</button>` : ""}
              <button type="button" class="btn btn-accent btn-xs" data-action="award-exit">回抽獎</button>
            `
            : ""
        }
      </div>

      <div class="dock-cluster dock-aimc-cluster">
        <a class="live-chip is-lottery" href="#aimc">飯糰</a>
        <div class="mc-dock-readout">
          <span id="mc-dock-status"></span>
          <span id="mc-keyboard-note" role="status" aria-hidden="true"
                title="離開輸入欄位或選單就可以再用快捷鍵">快捷鍵暫停 · 急停請按掣</span>
        </div>
        ${director.transport()}
      </div>

      <div class="dock-cluster dock-video-cluster">
        <span class="live-chip ${video.active ? "is-video" : "is-idle"}">${video.active ? (video.mode === "corner" ? "角落片" : "全屏片") : "影片"}</span>
        <span class="dock-label">${escapeHtml(video.title || video.filename || (hasVideos ? "待命" : "無影片"))}</span>
        <span id="dock-video-time" class="dock-time mono">${video.active ? `${formatMediaTime(tel.currentTime)}/${formatMediaTime(tel.duration)}` : "--:--"}</span>
        <div class="dock-controls">
          <button type="button" class="btn btn-secondary btn-xs" data-action="video-cmd" data-cmd="prev" ${hasVideos ? "" : "disabled"} title="上一支">⏮</button>
          <button type="button" class="btn btn-primary btn-xs" data-action="video-cmd" data-cmd="${isPlaying ? "pause" : "play"}" ${hasVideos ? "" : "disabled"} title="${isPlaying ? "暫停影片" : "播放影片"}">${isPlaying ? "⏸" : "▶"}</button>
          <button type="button" class="btn btn-danger btn-xs" data-action="video-cmd" data-cmd="stop" ${video.active ? "" : "disabled"} title="停止">⏹</button>
          <button type="button" class="btn btn-secondary btn-xs" data-action="video-cmd" data-cmd="next" ${hasVideos ? "" : "disabled"} title="下一支">⏭</button>
          <button type="button" class="btn btn-xs ${video.loop ? "btn-accent" : "btn-secondary"}" data-action="video-cmd" data-cmd="config" data-loop="${video.loop ? "false" : "true"}" title="循環播放">🔁</button>
          <button type="button" class="btn btn-xs ${video.mode === "corner" ? "btn-accent" : "btn-secondary"}" data-action="video-cmd" data-cmd="config" data-mode="${video.mode === "corner" ? "fullscreen" : "corner"}" title="全屏↔小角落">${video.mode === "corner" ? "◳ 角落" : "⛶ 全屏"}</button>
          <button type="button" class="btn btn-xs ${video.muted ? "btn-danger" : "btn-secondary"}" data-action="video-cmd" data-cmd="config" data-muted="${video.muted ? "false" : "true"}" title="靜音">${video.muted ? "🔇" : "🔊"}</button>
        </div>
      </div>
    </div>
  `;
}

function patchVideoTelemetryUi() {
  const tel = ui.state?.videos?.telemetry;
  const active = ui.state?.videos?.active;
  const rangeEl = document.getElementById("video-seek-range");
  if (!active?.active || !rangeEl || rangeEl.disabled) ui.isSeeking = false;
  if (!tel) return;

  const duration = Number(tel.duration) > 0 ? Number(tel.duration) : 0;
  const currentTime = Math.min(duration || Number(tel.currentTime) || 0, Number(tel.currentTime) || 0);

  const curEl = document.getElementById("video-time-current");
  const durEl = document.getElementById("video-time-duration");
  const bannerTimeEl = document.getElementById("banner-video-time");
  const dockTimeEl = document.getElementById("dock-video-time");

  if (!ui.isSeeking) {
    if (curEl) curEl.textContent = formatMediaTime(currentTime);
    if (durEl) durEl.textContent = formatMediaTime(duration);
    if (rangeEl) {
      rangeEl.disabled = !(active?.active && duration > 0);
      if (duration > 0) {
        rangeEl.max = duration.toFixed(2);
        rangeEl.value = currentTime.toFixed(2);
      }
    }
  }
  if (bannerTimeEl) {
    bannerTimeEl.textContent = `${formatMediaTime(currentTime)} / ${formatMediaTime(duration)}`;
  }
  if (dockTimeEl && active?.active) {
    dockTimeEl.textContent = `${formatMediaTime(currentTime)}/${formatMediaTime(duration)}`;
  }
  renderAlertBanners();
}

function computeSectionKeys(state) {
  const av = state.avatar || {};
  const vid = state.videos || {};
  const awards = state.awards || {};
  const prizesList = Array.isArray(state.stats?.prizes) ? state.stats.prizes : [];
  const nextPrize = prizesList.find(p => p.prizeId === state.selectedPrizeId) || null;
  const currentRoundPrize = state.currentRoundPrizeId
    ? prizesList.find(p => p.prizeId === state.currentRoundPrizeId) || null
    : null;
  const round = state.round
    ? [state.round.roundId, state.round.attempt, state.round.status, state.round.revealedAt]
    : null;
  const recordsSig = Array.isArray(state.records)
    ? state.records.map(r => `${r.recordId}:${r.status}`).join(",")
    : "";
  return {
    navCounts: JSON.stringify([
      state.serverEpoch, state.version, state.stageMode, state.hasHistory,
      state.stats?.poolWarnings?.length || 0,
      (state.stats?.pools || []).filter(p => p.shortageWarning).length,
      state.health?.errors?.length || 0,
      prizesList.length,
      prizesList.filter(p => p.status === "needs_redraw").length,
      prizesList.filter(p => p.remaining > 0).length,
      state.records?.length || 0,
      awards.sections?.length || 0,
      vid.items?.length || 0, vid.active?.active || false, vid.active?.mode || "",
      av.enabled, av.suppressedByVideo, av.live2dHealth?.online
    ]),
    liveBanner: JSON.stringify([
      state.serverEpoch, state.version, state.stageMode, state.selectedPrizeId, state.currentRoundPrizeId,
      nextPrize?.itemName || "", nextPrize?.label || "", nextPrize?.orderNumber ?? null, nextPrize?.nextDrawCount ?? null,
      currentRoundPrize?.itemName || "",
      round, awards.active?.sectionId, awards.active?.step, awards.active?.page, awards.active?.totalPages,
      awards.active?.title, vid.active, vid.items?.length || 0
    ]),
    dashboard: JSON.stringify([
      state.serverEpoch, state.version, state.storageError,
      state.health?.ok, state.health?.checks, state.health?.errors,
      state.stats?.totals, state.stats?.ft, state.stats?.pools
    ]),
    awards: JSON.stringify([
      state.serverEpoch, state.stageMode, awards.active, awards.presentedSectionIds,
      awards.errors, awards.sections, Boolean(vid.active?.active),
      av.awardPresenterMode, av.activeAwardHighlightIndex, av.cacheCoverage,
      state.director?.offline
    ]),
    aimc: JSON.stringify([
      state.serverEpoch, av.enabled, av.mode, av.slotOverride, av.suppressedByVideo,
      av.lotteryVoiceMuted, av.speakingText, av.live2dHealth?.online, av.live2dHealth?.studioUrl,
      av.cacheCoverage, av.soundboard?.length || 0, state.director?.studioDisabled, state.director?.offline
    ]),
    videos: JSON.stringify([
      state.serverEpoch, vid.items, vid.active, Number(vid.telemetry?.duration) || 0
    ]),
    prizes: JSON.stringify([
      state.serverEpoch, state.version, state.selectedPrizeId, state.currentRoundPrizeId,
      state.voidPrompt, Boolean(state.drawKeyLocked), round, ui.prizeFilter, state.stats?.prizes
    ]),
    records: JSON.stringify([
      state.serverEpoch, state.version, state.selectedPrizeId, state.voidPrompt,
      Boolean(state.drawKeyLocked), ui.recordFilter, ui.recordQuery, recordsSig
    ]),
    csvMeta: JSON.stringify([
      state.serverEpoch, state.hasHistory, state.datasetSummary,
      state.stats?.pools?.length || 0, state.stats?.totals?.totalWinnerQuota || 0,
      awards.sections?.length || 0, awards.totalWinners || 0, ui.csvPreview?.kind || null
    ]),
    liveDock: JSON.stringify([
      state.serverEpoch, state.stageMode, round, awards.active?.sectionId, awards.active?.step,
      awards.active?.page, awards.active?.totalPages, awards.active?.hasPrev, awards.active?.hasNext,
      awards.active?.title, vid.active, (vid.items || []).length > 0
    ])
  };
}

function renderAll({ force = false } = {}) {
  updateSyncPill();
  renderAlertBanners({ force });
  renderMirrorStatus({ force });

  if (!ui.state) return;

  const loadingEl = document.getElementById("initial-loading");
  const sectionsEl = document.getElementById("admin-sections");
  if (loadingEl) loadingEl.hidden = true;
  if (sectionsEl) sectionsEl.hidden = false;

  const nextKeys = computeSectionKeys(ui.state);
  const runSection = (name, fn) => {
    if (force || ui.sectionKeys[name] !== nextKeys[name]) {
      fn();
      ui.sectionKeys[name] = nextKeys[name];
    }
  };

  runSection("navCounts", renderNavCounts);
  runSection("liveBanner", renderLiveStageBanner);
  runSection("dashboard", renderDashboardSection);
  runSection("awards", renderAwardsSection);
  runSection("aimc", renderAimcSection);
  runSection("videos", renderVideosSection);
  runSection("prizes", renderPrizeSection);
  runSection("records", renderRecordsSection);
  runSection("csvMeta", renderCsvSectionMeta);
  runSection("liveDock", renderLiveDock);
  patchVideoTelemetryUi();
  syncFacialControls();
  director.render();
  if (ui.csvPreview) {
    renderCsvValidationPanel();
  }

  ui.lastRenderedVersion = ui.state.version ?? null;
  ui.lastRenderedShowSeq = ui.state.showSeq ?? null;
  ui.lastRenderedContentSeq = ui.state.contentSeq ?? null;
}

const redrawLockText = "補抽提示播完或停聲後才可更改下一輪";
const drawKeyLockText = "舞台鍵盤已鎖，請先解除鎖定再更改下一輪";
function selectionLockReason(state) {
  if (state?.drawKeyLocked) return drawKeyLockText;
  if (state?.voidPrompt === "auto") return redrawLockText;
  return "";
}

function selectionGuard(state) {
  const reason = selectionLockReason(state);
  return reason ? `disabled title="${reason}"` : "";
}

function updateSelectionGuard(button) {
  const reason = selectionLockReason(ui.state);
  button.disabled = Boolean(reason);
  if (reason) button.title = reason;
  else button.removeAttribute("title");
}

function applyAdminState(data, forceRender = false) {
  const prev = ui.state;
  if (!data || isOlderStageState(prev, data)) return false;
  const reconnect = !!ui.connectionError;
  ui.connectionError = null;
  ui.lastSyncAt = new Date();
  ui.state = data;
  const editing = document.activeElement?.matches?.("[data-playlist-field='title']");
  const structural = ui.lastRenderedContentSeq == null
    ? data.showSeq !== ui.lastRenderedShowSeq : data.contentSeq !== ui.lastRenderedContentSeq;
  const a = data.avatar || {};
  const old = prev?.avatar || {};
  if (forceRender || !prev || data.version !== ui.lastRenderedVersion ||
      prev.serverEpoch !== data.serverEpoch || (structural && !editing)) {
    renderAll({ force: forceRender });
    return true;
  }
  // Name highlights, audio readiness and frame samples arrive on both consoles.
  // Patch only their own controls so a held key or focused field stays put.
  updateSyncPill();
  renderMirrorStatus();
  renderAlertBanners({ force: reconnect });
  if (prev.voidPrompt !== data.voidPrompt || Boolean(prev.drawKeyLocked) !== Boolean(data.drawKeyLocked)) {
    document.querySelectorAll('[data-action="select-prize"]').forEach(updateSelectionGuard);
    delete ui.sectionKeys.prizes;
    delete ui.sectionKeys.records;
  }
  // Acknowledgements can change the reveal phase without editing a prize or
  // playlist. Do not rebuild controls on routine frame or audio reports.
  const prevVid = prev.videos?.active || {};
  const nextVid = data.videos?.active || {};
  const videoChanged = ["active", "status", "commandSeq", "muted", "filename", "mode", "corner",
    "cornerSize", "loop", "endBehavior", "volume"].some(k => prevVid[k] !== nextVid[k]);
  const roundChanged = ["roundId", "attempt", "status", "revealedAt"].some(k => prev.round?.[k] !== data.round?.[k]);
  if (videoChanged) {
    renderVideosSection({ skipTable: editing });
    delete ui.sectionKeys.videos;
  }
  if (roundChanged || videoChanged) {
    renderLiveStageBanner();
    renderLiveDock();
    delete ui.sectionKeys.liveBanner;
    delete ui.sectionKeys.liveDock;
  }
  if (roundChanged) {
    renderPrizeSection();
    delete ui.sectionKeys.prizes;
  }
  patchVideoTelemetryUi();
  const coverage = a.cacheCoverage;
  const packChanged = coverage?.readyTotal !== old.cacheCoverage?.readyTotal ||
    coverage?.totalExpected !== old.cacheCoverage?.totalExpected ||
    coverage?.verified !== old.cacheCoverage?.verified || coverage?.invalidAwards !== old.cacheCoverage?.invalidAwards ||
    a.voiceId !== old.voiceId;
  if (Boolean(prevVid.active) !== Boolean(nextVid.active) || packChanged || a.awardPresenterMode !== old.awardPresenterMode) {
    renderAwardsSection();
    delete ui.sectionKeys.awards;
  } else if (a.activeAwardHighlightIndex !== old.activeAwardHighlightIndex) {
    document.querySelectorAll("#award-active-spotlight .award-winner-chip").forEach((chip, index) => {
      const active = index === a.activeAwardHighlightIndex;
      chip.classList.toggle("is-speaking-chip", active);
      const icon = chip.querySelector("[data-voice-icon]");
      if (icon) icon.hidden = !active;
    });
    delete ui.sectionKeys.awards;
  }
  const avatarChanged = packChanged || a.live2dHealth?.online !== old.live2dHealth?.online ||
      ["enabled", "slotOverride", "mode", "lotteryVoiceMuted", "suppressedByVideo"].some(k => a[k] !== old[k]);
  if (videoChanged || avatarChanged) {
    renderNavCounts();
    delete ui.sectionKeys.navCounts;
  }
  if (avatarChanged) {
    renderAimcSection();
    delete ui.sectionKeys.aimc;
  } else if (a.speakingText !== old.speakingText) {
    const cue = document.getElementById("aimc-current-cue");
    if (cue) {
      cue.hidden = !a.speakingText;
      cue.textContent = a.speakingText ? "🔊 正在播報　" + a.speakingText : "";
    }
    delete ui.sectionKeys.aimc;
  }
  syncFacialControls();
  director.render();
  return true;
}

async function fetchAdminState({ forceRender = false, showToastOnSuccess = false } = {}) {
  const { httpOk, data, networkError } = await apiRequest("/api/state?view=admin");

  if (networkError || !httpOk || !data) {
    ui.disconnectMonitor?.();
    ui.connectionError = networkError || data?.error || "伺服器回應異常";
    updateSyncPill();
    renderAlertBanners();
    if (showToastOnSuccess) {
      showToast(`同步失敗：${ui.connectionError}`, "error");
    }
    return false;
  }

  if (!applyAdminState(data, forceRender)) return false;

  if (showToastOnSuccess) {
    showToast(`已同步最新狀態（v${data.version ?? 0}）`, "info", 2200);
  }
  return true;
}

let refreshing = false;
let refreshPending = false;
async function refreshAdminEvents() {
  if (refreshing) {
    refreshPending = true;
    return;
  }
  refreshing = true;
  try {
    do {
      refreshPending = false;
      if (!ui.isMutating) await fetchAdminState();
    } while (refreshPending);
  } finally {
    refreshing = false;
  }
}

function connectAdminEvents() {
  if (typeof window.EventSource !== "function") return;
  if (ui.eventSource) {
    ui.eventSource.close();
  }
  const source = new EventSource("/api/events");
  source.addEventListener("update", refreshAdminEvents);
  source.addEventListener("connected", () => {
    refreshAdminEvents();
    scheduleNextPoll();
  });
  source.addEventListener("error", () => {
    ui.disconnectMonitor?.();
    scheduleNextPoll();
  });
  source.addEventListener("telemetry", event => {
    try {
      const tel = JSON.parse(event.data);
      if (ui.state?.videos) {
        const active = ui.state.videos.active;
        if ((Number.isFinite(Number(tel?.commandSeq)) && Number.isFinite(Number(active?.commandSeq)) &&
             Number(tel.commandSeq) < Number(active.commandSeq)) ||
            (active?.active && tel?.filename && active.filename && tel.filename !== active.filename) ||
            (!active?.active && ["playing", "paused", "autoplay-muted", "ended-hold"].includes(tel?.status))) return;
        ui.state.videos.telemetry = tel;
        patchVideoTelemetryUi();
      }
    } catch (_) {
      // Ignore malformed telemetry payload
    }
  });
  ui.eventSource = source;
}

function currentPollIntervalMs() {
  const sseOpen =
    typeof EventSource !== "undefined" &&
    ui.eventSource &&
    ui.eventSource.readyState === EventSource.OPEN;
  return sseOpen && !ui.connectionError ? POLL_INTERVAL_SSE_OPEN_MS : POLL_INTERVAL_DISCONNECTED_MS;
}

function teardownAdminResources() {
  ui.tornDown = true;
  ui.eventSource?.close();
  ui.eventSource = null;
  window.clearTimeout(ui.pollTimer);
  ui.pollTimer = null;
}

function scheduleNextPoll() {
  if (ui.tornDown) return;
  if (ui.pollTimer) window.clearTimeout(ui.pollTimer);
  ui.pollTimer = window.setTimeout(async () => {
    await refreshAdminEvents();
    scheduleNextPoll();
  }, currentPollIntervalMs());
}

function editExpectation(view) {
  return {
    expectedVersion: view.version,
    expectedServerEpoch: view.serverEpoch,
    expectedNextRoundId: view.nextRoundId
  };
}

async function handleSelectPrize(prizeId, triggerButton) {
  if (ui.isMutating || !ui.state) return;
  ui.isMutating = true;
  if (triggerButton) triggerButton.disabled = true;

  try {
    const { httpOk, status, data, networkError } = await apiRequest("/api/admin/select-prize", {
      method: "POST",
      body: JSON.stringify({ prizeId, ...editExpectation(ui.state) })
    });

    if (networkError || !httpOk || !data?.ok) {
      if (networkError) void fetchAdminState();
      showToast(data?.error || networkError || "切換下一輪獎項失敗", "error");
      if (status === 409) await fetchAdminState();
      return;
    }

    if (data.state) {
      applyAdminState(data.state, true);
    } else {
      await fetchAdminState({ forceRender: true });
    }

    const chosen = getOrderedPrizes(ui.state).find(p => p.prizeId === prizeId);
    const label = chosen ? `${getPrizeDisplayLabel(chosen)} · ${chosen.itemName}` : prizeId;
    showToast(`已將下一輪切換為「${label}」，投影舞台將自動同步`, "success");
  } finally {
    ui.isMutating = false;
    if (triggerButton && triggerButton.isConnected) updateSelectionGuard(triggerButton);
  }
}

function openVoidModal(recordId) {
  const records = Array.isArray(ui.state?.records) ? ui.state.records : [];
  const rec = records.find(r => r.recordId === recordId);
  if (!rec || rec.status !== "VALID") {
    showToast("找不到可作廢的有效得獎紀錄", "error");
    return;
  }

  ui.voidPreviousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  ui.voidModalRecord = { ...rec, expected: editExpectation(ui.state) };
  ui.voidSubmitting = false;

  const modal = document.getElementById("void-modal");
  const summaryEl = document.getElementById("void-modal-summary");
  const noteEl = document.getElementById("void-modal-note");
  const checkbox = document.getElementById("void-select-redraw");
  const checkboxLabel = document.getElementById("void-select-redraw-label");
  const confirmBtn = document.getElementById("void-modal-confirm");
  const subItemText = String(rec.subItem || "").trim();

  if (summaryEl) {
    summaryEl.innerHTML = `
      <dt>得獎人</dt>
      <dd>${escapeHtml(rec.name)}（${escapeHtml(rec.department || "—")}）</dd>
      <dt>抽獎券號</dt>
      <dd class="mono">${escapeHtml(rec.ticketNo)} ／ ${escapeHtml(rec.participantId || "—")}</dd>
      <dt>參加者組別</dt>
      <dd>${escapeHtml(rec.pool)}（退回 1 名配額）</dd>
      <dt>抽獎主題 (A)</dt>
      <dd>${escapeHtml(rec.label || rec.prizeId)} · ${escapeHtml(rec.itemName)} ${formatTierBadge(rec.tier)}</dd>
      ${
        subItemText
          ? `<dt>細項獎品 (B)</dt><dd><span class="subitem-pill">${escapeHtml(subItemText)}</span></dd>`
          : ""
      }
    `;
  }
  if (noteEl) {
    noteEl.innerHTML = subItemText
      ? `確認後此紀錄將永久標記為 <strong>VOIDED</strong>（該抽獎券不可再次中獎），將退回該組配額並重開「<strong>${escapeHtml(subItemText)}</strong>」補抽名額。`
      : `確認後此紀錄將永久標記為 <strong>VOIDED</strong>（該抽獎券不可再次中獎），原參加者組別已用配額將退回 1 名，並重新開放該獎項 1 個補抽缺額。`;
  }
  if (checkbox) checkbox.checked = true;
  if (checkboxLabel) {
    checkboxLabel.textContent = subItemText
      ? `同時將「${rec.itemName}（補抽：${subItemText}）」設為下一輪補抽`
      : `同時將「${rec.itemName}」設為下一輪補抽`;
  }
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = "確認作廢";
  }
  if (modal) {
    modal.hidden = false;
    setAdminBackgroundInert(true);
    (document.getElementById("void-modal-cancel") || confirmBtn)?.focus();
  }
}

function closeVoidModal() {
  if (ui.voidSubmitting) return;
  const prevFocus = ui.voidPreviousFocus;
  ui.voidPreviousFocus = null;
  ui.voidModalRecord = null;
  const modal = document.getElementById("void-modal");
  if (modal) modal.hidden = true;
  setAdminBackgroundInert(false);
  try {
    const target = prevFocus?.isConnected && !prevFocus.disabled ? prevFocus : document.getElementById("record-search");
    target?.focus();
  } catch (_) {}
}

async function handleConfirmVoid() {
  const rec = ui.voidModalRecord;
  if (!rec || ui.voidSubmitting) return;

  const checkbox = document.getElementById("void-select-redraw");
  const selectForRedraw = checkbox ? Boolean(checkbox.checked) : true;
  const confirmBtn = document.getElementById("void-modal-confirm");

  ui.voidSubmitting = true;
  ui.isMutating = true;
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = "處理中…";
  }

  try {
    const { httpOk, status, data, networkError } = await apiRequest("/api/admin/void", {
      method: "POST",
      body: JSON.stringify({
        recordId: rec.recordId,
        ...rec.expected,
        selectForRedraw
      })
    });

    if (networkError || !httpOk || !data?.ok) {
      if (networkError) void fetchAdminState();
      showToast(data?.error || networkError || "作廢操作失敗", "error");
      if (status === 409) {
        ui.voidSubmitting = false;
        closeVoidModal();
        await fetchAdminState();
      }
      return;
    }

    if (data.state) {
      applyAdminState(data.state, true);
    } else {
      await fetchAdminState({ forceRender: true });
    }

    ui.voidSubmitting = false;
    closeVoidModal();

    const subItemText = String(rec.subItem || "").trim();
    const redrawTarget = subItemText ? `${rec.itemName}（補抽：${subItemText}）` : rec.itemName;
    const msg = selectForRedraw
      ? `已作廢「${rec.name}」之得獎紀錄、退回「${rec.pool}」配額，並將「${redrawTarget}」設為下一輪補抽`
      : `已作廢「${rec.name}」之得獎紀錄並退回「${rec.pool}」配額${subItemText ? `（重開「${subItemText}」補抽名額）` : ""}`;
    showToast(msg, "success", 5200);
  } finally {
    ui.voidSubmitting = false;
    ui.isMutating = false;
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = "確認作廢";
    }
  }
}

async function handleResetAll() {
  if (ui.isMutating || ui.confirmModal || !ui.state) return;
  if (ui.state.round && ui.state.round.status !== "completed") {
    return showToast("請先完成本輪揭曉", "error");
  }
  const expected = editExpectation(ui.state);

  const confirmed = await openConfirmModal({
    kind: "reset",
    steps: [
      {
        title: "重置所有抽獎紀錄（第一步）",
        message: "確定要重置所有抽獎紀錄嗎？\n\n此操作將清除所有已抽出（VALID）與已作廢（VOIDED）的紀錄，並將各組別配額與獎項進度全部歸零。",
        confirmLabel: "繼續至最終確認",
        variant: "danger"
      },
      {
        title: "最終確認：清空所有抽獎紀錄",
        message: "【再次確認】重置後無法復原！\n\n建議先點擊「匯出稽核 CSV / Excel」留存備份。確定立即清空所有抽獎紀錄嗎？",
        confirmLabel: "確定立即重置",
        variant: "danger"
      }
    ]
  });
  if (!confirmed) return;

  const resetBtn = document.getElementById("btn-reset");
  ui.isMutating = true;
  if (resetBtn) resetBtn.disabled = true;

  try {
    const { httpOk, status, data, networkError } = await apiRequest("/api/admin/reset", {
      method: "POST",
      body: JSON.stringify(expected)
    });

    if (networkError || !httpOk || !data?.ok) {
      if (networkError) void fetchAdminState();
      showToast(data?.error || networkError || "重置所有紀錄失敗", "error");
      if (status === 409) await fetchAdminState();
      return;
    }

    if (data.state) {
      applyAdminState(data.state, true);
    } else {
      await fetchAdminState({ forceRender: true });
    }

    showToast("已重置所有抽獎紀錄，組別配額與投影舞台已歸零同步", "success", 4800);
  } finally {
    ui.isMutating = false;
    if (resetBtn) resetBtn.disabled = false;
  }
}

async function handleValidateCsv(kind, fileName, csvText) {
  const pending = {
    kind,
    fileName,
    csvText,
    result: null,
    loading: true,
    applying: false
  };
  ui.csvPreview = pending;
  updateActiveCsvCardHighlight();
  renderCsvValidationPanel();

  const { httpOk, status, data, networkError } = await apiRequest("/api/admin/csv/validate", {
    method: "POST",
    body: JSON.stringify({ kind, csvText })
  });
  if (ui.csvPreview !== pending) return;

  if (networkError) {
    ui.csvPreview = {
      kind,
      fileName,
      csvText,
      loading: false,
      applying: false,
      result: {
        ok: false,
        kind,
        blockedByHistory: false,
        parseErrors: [],
        previewHeaders: [],
        previewRows: [],
        totalRowCount: 0,
        health: null,
        error: `無法連線至伺服器進行檢核：${networkError}`
      }
    };
    renderCsvValidationPanel();
    showToast(`CSV 檢核連線失敗：${networkError}`, "error");
    return;
  }

  const normalizedResult = data && typeof data === "object" ? { ...data } : { ok: false };
  if (
    !httpOk &&
    !normalizedResult.error &&
    !normalizedResult.blockedByHistory &&
    !(Array.isArray(normalizedResult.parseErrors) && normalizedResult.parseErrors.length > 0) &&
    !(Array.isArray(normalizedResult.health?.checks) && normalizedResult.health.checks.length > 0)
  ) {
    normalizedResult.ok = false;
    normalizedResult.error = `伺服器回應異常（HTTP ${status}）`;
  }

  ui.csvPreview = {
    kind,
    fileName,
    csvText,
    loading: false,
    applying: false,
    result: normalizedResult
  };
  renderCsvValidationPanel();

  const panel = document.getElementById("csv-validation-container");
  if (panel) {
    panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

async function handleApplyCsv() {
  const preview = ui.csvPreview;
  if (!preview || preview.loading || preview.applying || ui.isMutating) return;

  const dataset = CSV_DATASET_MAP.get(preview.kind);
  const blocked = Boolean(
    preview.result?.blockedByHistory || (ui.state?.hasHistory && dataset?.blockedWhenHistory)
  );
  if (!preview.result?.ok || blocked) {
    showToast("檢核尚未通過或受已開獎保護阻擋，無法套用", "error");
    return;
  }

  preview.applying = true;
  ui.isMutating = true;
  renderCsvValidationPanel();

  try {
    const { httpOk, status, data, networkError } = await apiRequest("/api/admin/csv/apply", {
      method: "POST",
      body: JSON.stringify({
        kind: preview.kind,
        csvRevision: preview.result.csvRevision,
        csvText: preview.csvText
      })
    });

    if (networkError || !httpOk || !data?.ok) {
      preview.applying = false;
      preview.result = {
        ...(preview.result || {}),
        ...(data || {}),
        ...(status === 409 ? { health: null, csvRevision: null } : {}),
        ok: false,
        error: data?.error || networkError || "套用設定檔失敗"
      };
      renderCsvValidationPanel();
      showToast(preview.result.error, "error", 5000);
      if (status === 409) await fetchAdminState();
      return;
    }

    const label = dataset ? `${dataset.title}（${dataset.filename}）` : preview.kind;
    ui.csvPreview = null;

    if (data.state) {
      applyAdminState(data.state, true);
    } else {
      await fetchAdminState({ forceRender: true });
    }

    renderCsvValidationPanel();
    updateActiveCsvCardHighlight();
    showToast(`已套用 ${label} 並完成即時熱重載，無須重啟伺服器！`, "success", 5200);
  } finally {
    ui.isMutating = false;
    if (ui.csvPreview) {
      ui.csvPreview.applying = false;
    }
  }
}

function awardExpectation() {
  const current = ui.state?.director?.progress?.revision;
  return current ? { expectedAwardRevision: current } : { expectedShowSeq: ui.state?.showSeq };
}

function videoExpectation() {
  const seq = ui.state?.videos?.active?.commandSeq;
  return {
    expectedPlaybackRevision: ui.state?.director?.playbackRevision ?? null,
    ...(Number.isInteger(seq) ? { expectedVideoCommandSeq: seq } : {})
  };
}

async function handlePresentAward({ sectionId, skipCover = false, playLinkedVideo, displayOnly = false, videoMode = "corner" }) {
  const { httpOk, status, data, networkError } = await apiRequest("/api/admin/awards/present", {
    method: "POST",
    body: JSON.stringify({
      sectionId, skipCover, displayOnly, playLinkedVideo: displayOnly ? false : playLinkedVideo,
      videoMode, ...awardExpectation(), ...videoExpectation()
    })
  });
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "切換頒獎畫面失敗", "error");
    if (!networkError && (status === 409 || data?.code === "STALE_VIDEO_COMMAND")) {
      void fetchAdminState({ forceRender: true });
    }
    return;
  }
  if (data.state) {
    applyAdminState(data.state, true);
  }
  const title = data.state?.awards?.active?.title || sectionId;
  showToast(
    data.state?.videos?.active?.active && !displayOnly
      ? `已切入頒獎「${title}」並同步於小角落播放關聯影片`
      : `已將大屏幕切至頒獎「${title}」（${skipCover ? "名單頁" : "標題封面"}）`,
    "success",
    2600
  );
}

async function handleNavigateAward(action) {
  const { httpOk, data, networkError } = await apiRequest("/api/admin/awards/navigate", {
    method: "POST",
    body: JSON.stringify({ action, ...awardExpectation() })
  });
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "頒獎翻頁失敗", "error");
    return;
  }
  if (data.state) {
    applyAdminState(data.state, true);
  }
}

async function handleExitAward({ stopVideo = false } = {}) {
  const { httpOk, data, networkError } = await apiRequest("/api/admin/awards/exit", {
    method: "POST",
    body: JSON.stringify({ stopVideo, ...awardExpectation() })
  });
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "返回抽獎舞台失敗", "error");
    return;
  }
  if (data.state) {
    applyAdminState(data.state, true);
  }
  showToast("已無縫返回抽獎待機舞台（原輪次進度已保留）", "info", 2400);
}

async function handleClearPresentedAwards() {
  if (ui.clearPresentedSubmitting || ui.isMutating || ui.confirmModal) return;
  const presented = ui.state?.awards?.presentedSectionIds ?? ui.state?.awards?.presentedIds ?? [];
  if (!Array.isArray(presented) || presented.length === 0) {
    showToast("目前沒有「已頒發」標記", "info", 2200);
    return;
  }
  const confirmed = await openConfirmModal({
    kind: "clear-presented",
    title: "確認清除所有「已頒發」標記",
    message: `確定要清除目前 ${presented.length} 個頒獎部分的「已頒發」標記嗎？\n\n此操作只清除控台勾選標記，不會影響抽獎紀錄。`,
    confirmLabel: "確認清除",
    cancelLabel: "取消",
    variant: "danger"
  });
  if (!confirmed) return;
  if (ui.clearPresentedSubmitting || ui.isMutating) return;

  const btn = document.getElementById("btn-clear-presented");
  if (btn) btn.disabled = true;
  ui.clearPresentedSubmitting = true;
  ui.isMutating = true;
  try {
    const { httpOk, data, networkError } = await apiRequest("/api/admin/awards/clear-presented", {
      method: "POST",
      body: JSON.stringify({})
    });
    if (networkError || !httpOk || !data?.ok) {
      showToast(data?.error || networkError || "清除標記失敗", "error");
      if (networkError) void fetchAdminState();
      return;
    }
    if (data.state) applyAdminState(data.state, true);
    showToast("已清除所有「已頒發」標記", "info", 2200);
  } finally {
    ui.clearPresentedSubmitting = false;
    ui.isMutating = false;
    if (btn) btn.disabled = false;
  }
}

async function handleVideoControl(payload, { silent = false } = {}) {
  if (["play", "toggle", "load-play", "next", "prev", "seek"].includes(payload.action)) {
    payload = { ...videoExpectation(), ...payload };
  }
  const { httpOk, status, data, networkError } = await apiRequest("/api/admin/videos/control", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "影片播控指令失敗", "error");
    if (!networkError && (status === 409 || status === 400 || data?.code === "STALE_VIDEO_COMMAND")) {
      void fetchAdminState({ forceRender: true });
    }
    return;
  }
  if (data.state) {
    applyAdminState(data.state, true);
  }
  if (!silent && payload.action === "stop") {
    showToast("已停止並隱藏影片疊加層", "info", 2000);
  }
}

async function handleAvatarControl(payload) {
  const { httpOk, data, networkError } = await apiRequest("/api/admin/avatar/control", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "AI MC 控制指令失敗", "error");
    return false;
  }
  if (data.state) {
    applyAdminState(data.state);
  }
  if (payload.action === "panic-hide") {
    showToast("已發出急停，請核對投影確認", "info", 2000);
  }
  return data ?? true;
}

async function handleAvatarSpeak({ presetId = "", text = "", clearInputEl = null } = {}) {
  const { httpOk, data, networkError } = await apiRequest("/api/admin/avatar/speak", {
    method: "POST",
    body: JSON.stringify({
      ...(presetId ? { presetId } : { text }),
      expectedPlaybackRevision: ui.state?.director?.playbackRevision ?? null
    })
  });
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "AI MC 語音播報失敗", "error");
    return;
  }
  if (clearInputEl) clearInputEl.value = "";
  if (data.state) {
    applyAdminState(data.state);
  }
  showToast(data.waiting ? "已排入下一句" : "已送至主投影，等候起播", "info", 1800);
}

async function handleAvatarPrebake({ allVoices = false } = {}) {
  showToast("正在檢查並補齊本地粵英日語音快取…", "info", 2400);
  const { httpOk, data, networkError } = await apiRequest("/api/admin/avatar/prebake", {
    timeoutMs: 180000,
    method: "POST",
    body: JSON.stringify({ allVoices })
  });
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "語音快取生成失敗", "error");
    return;
  }
  if (data.state) {
    applyAdminState(data.state, true);
  }
  const s = data.summary || {};
  showToast(
    `語音快取檢查完成：新增合成 ${s.synthesizedCount || 0} 句、快取命中 ${s.cachedCount || 0} 句`,
    "success",
    3200
  );
}

async function handleAvatarCheckHealth() {
  const { httpOk, data, networkError } = await apiRequest("/api/admin/avatar/status?force=1");
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "檢查 Live2D 狀態失敗", "error");
    return;
  }
  if (ui.state?.avatar && data.live2dHealth) {
    ui.state.avatar.live2dHealth = data.live2dHealth;
    if (data.cacheCoverage) ui.state.avatar.cacheCoverage = data.cacheCoverage;
    renderAll();
  }
  showToast(
    data.live2dHealth?.online
      ? `Studio 回應正常 · ${data.live2dHealth.studioUrl}，請另核對角色首幀`
      : "未能連接 Studio，請手動核對演出模式",
    data.live2dHealth?.online ? "success" : "info",
    2800
  );
}

async function savePlaylistItems(nextItems) {
  const { httpOk, status, data, networkError } = await apiRequest("/api/admin/videos/playlist", {
    method: "PUT",
    body: JSON.stringify(buildPlaylistSavePayload(nextItems, ui.state))
  });
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "儲存播放清單設定失敗", "error");
    await reconcilePlaylistSaveFailure({ status, data, networkError, applyAdminState, fetchAdminState });
    return;
  }
  if (data.state) {
    applyAdminState(data.state, true);
  }
}

async function handleMovePlaylistItem(filename, direction) {
  const items = [...(ui.state?.videos?.items || [])];
  const idx = items.findIndex(item => item.filename === filename);
  const nextIdx = idx + direction;
  if (idx < 0 || nextIdx < 0 || nextIdx >= items.length) return;
  const [moved] = items.splice(idx, 1);
  items.splice(nextIdx, 0, moved);
  await savePlaylistItems(items);
}

async function handleUpdatePlaylistField(filename, field, value) {
  const items = (ui.state?.videos?.items || []).map(item =>
    item.filename === filename ? { ...item, [field]: value } : item
  );
  await savePlaylistItems(items);
}

async function handleDeleteVideo(filename) {
  if (ui.confirmModal) return;
  const snapshotItem = (ui.state?.videos?.items || []).find(item => item.filename === filename) || null;
  const confirmed = await openConfirmModal({
    kind: "delete-video",
    title: "確認刪除影片檔案",
    message: `確定要刪除影片「${filename}」嗎？此操作將從伺服器資料夾移除該檔案。`,
    confirmLabel: "確認刪除",
    variant: "danger"
  });
  if (!confirmed) return;

  const params = new URLSearchParams();
  if (snapshotItem && Number.isFinite(snapshotItem.sizeBytes)) {
    params.set("expectedSizeBytes", String(snapshotItem.sizeBytes));
  }
  if (snapshotItem && Number.isFinite(snapshotItem.mtimeMs)) {
    params.set("expectedMtimeMs", String(snapshotItem.mtimeMs));
  }
  const qs = params.toString();
  const { httpOk, status, data, networkError } = await apiRequest(
    `/api/admin/videos/${encodeURIComponent(filename)}${qs ? `?${qs}` : ""}`,
    { method: "DELETE" }
  );
  if (networkError || !httpOk || !data?.ok) {
    showToast(data?.error || networkError || "刪除影片失敗", "error");
    if (status === 409) {
      if (data?.state) applyAdminState(data.state, true);
      else await fetchAdminState({ forceRender: true });
    }
    return;
  }
  if (data.state) {
    applyAdminState(data.state, true);
  }
  showToast(`已刪除影片「${filename}」`, "info", 2400);
}

function uploadSingleVideoStream(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/admin/videos/upload");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && typeof onProgress === "function") {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch (_) {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.ok) {
        resolve(data);
      } else {
        reject(new Error(data?.error || `上傳失敗（HTTP ${xhr.status}）`));
      }
    };
    xhr.onerror = () => reject(new Error("網絡錯誤，影片上傳中斷"));
    xhr.send(file);
  });
}

async function handleUploadVideos(files) {
  if (ui.uploadingVideos) {
    showToast("已有影片正在上傳中，請稍候完成", "info");
    return;
  }
  ui.uploadingVideos = true;
  const progressEl = document.getElementById("video-upload-progress");
  if (progressEl) progressEl.hidden = false;

  let uploadedCount = 0;
  try {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (progressEl) {
        progressEl.textContent = `上傳中 (${i + 1}/${files.length})：${file.name} 0%`;
      }
      const res = await uploadSingleVideoStream(file, pct => {
        if (progressEl) {
          progressEl.textContent = `上傳中 (${i + 1}/${files.length})：${file.name} ${pct}%`;
        }
      });
      uploadedCount += 1;
      if (res.state && !isOlderStageState(ui.state, res.state)) {
        ui.state = res.state;
        ui.lastSyncAt = new Date();
      }
    }
    renderAll();
    showToast(`已成功上傳 ${uploadedCount} 支影片並加入播放清單！`, "success", 3600);
  } catch (err) {
    showToast(err.message || "影片上傳失敗", "error", 5000);
    await fetchAdminState({ forceRender: true });
  } finally {
    ui.uploadingVideos = false;
    if (progressEl) {
      progressEl.hidden = true;
      progressEl.textContent = "";
    }
  }
}

async function init() {
  window.addEventListener("pagehide", teardownAdminResources);
  mountShell();
  await fetchAdminState({ forceRender: true });
  if (ui.tornDown) return;
  handleAvatarCheckHealth().catch(() => {});
  connectAdminEvents();
  scheduleNextPoll();
}

init();
