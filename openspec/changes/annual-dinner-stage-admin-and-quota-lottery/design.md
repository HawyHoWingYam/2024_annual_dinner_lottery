# Design

## Context

See `proposal.md` - Why。現有架構為單頁前端（[product/src/lottery/index.js](product/src/lottery/index.js) 經 Webpack 編譯至 `product/dist/`）搭配 Express 伺服器（[server/server.js](server/server.js)）。目前存在四個主要技術限制：
1. 抽獎演算原本在前端瀏覽器執行後再分兩次 POST 寫回 `/saveData` 與 `/saveLotteryResults`，無法在雙螢幕（`/` 投影舞台＋`/admin.html` 控台）情境下維持單一真相與配額原子性。
2. `users.csv` 僅於伺服器開機時讀取一次且無熱重載機制；`prizes.csv` 與 `prize_items.csv` 採一對多拆表，已不符新領域模型。
3. [server/server.js](server/server.js) 的全域 `app.all("*")` 會覆寫 `Content-Type: application/json`，將干擾多頁 HTML 與 CSV/XLSX 檔案下載。
4. 得獎卡片與貨架共用 [product/src/img/onigiri-plain.svg](product/src/img/onigiri-plain.svg)（帶紫菜、比例偏瘦長 `120x112`），且 `openReveal()` 在單一 GSAP 時間軸中於 `namesEnd + 2.05s` 自動淡出。

## Goals / Non-Goals

**Goals:**
- 將抽獎判定、組別配額追蹤、動態 `FT Safeguard` 與作廢回補收斂為後端單一權威狀態與純函式引擎，並確保雙畫面狀態一致、零競態。
- 提供無須重啟伺服器的三類 CSV 範本下載、上傳驗證健康檢查表與熱更新，以及完整 `VALID / VOIDED` 稽核匯出。
- 讓投影舞台 `/` 成為無分級感、全鍵盤操作、面向 700 人宴會廳 16:9 投影幕可讀之滿版大字體揭曉介面，並於動畫後無限期停留、由人手淡出。
- 統一全站飯糰素材為圓角等邊三角比例，拆分無紫菜得獎飯糰呈現「人名在上、部門名在下」，並於具細項獎品時在飯糰下方呈現獨立 B 框。

**Non-Goals:**
- 不實作帳號登入、權限分級或遠端雲端資料庫（維持本機檔案型狀態與內網活動部署）。
- 不導入外部前端框架（如 React / Vue）或 WebSocket 第三方基礎設施；控台頁沿用輕量原生 HTML/CSS/JS 與 Webpack 建置。
- 不改動現有待機店鋪底圖（`onigiri-shopfront.webp`）、補貨員精靈圖動畫與屋頂開啟／飯糰雨核心粒子機制（僅調整飯糰雨素材比例）。

## Decisions

1. **後端權威狀態與純函式規則引擎（`server/cache/state.json` + `lotteryEngine.cjs`）**
   - 將抽獎執行從瀏覽器移至後端 API（`POST /api/draw`），由共用的純函式模組 [product/src/lottery/lotteryEngine.cjs](product/src/lottery/lotteryEngine.cjs)（或移至 `shared/` / 由 server 與測試共同 `require`）負責健康檢查、候選池過濾、均等抽籤、動態 `FT Safeguard` 與作廢後配額計算。
   - 狀態以單一原子檔 `server/cache/state.json` 儲存（包含 `version` 遞增版本號、`selectedPrizeId`、`records: [{ recordId, prizeId, label, itemName, subItem, tier, ticketNo, participantId, name, department, pool, status: "VALID"|"VOIDED", drawnAt, voidedAt }]`、`roundSequence`），每次開獎／作廢／重置／切獎同步遞增 `version` 並同步更新稽核檔 `server/cache/lottery_results.csv`。針對設定了 `sub_items`（如 `品名:數量|品名:數量` 或單一品名）的獎項，系統會追蹤每個細項槽位配發與作廢回補，作廢單筆得獎紀錄時精準重開其對應 `subItem` 補抽名額。
   - **替代方案**：保留前端抽獎再由兩頁各自輪詢拼湊狀態 → 在雙螢幕開獎與作廢交錯時極易發生配額超抽或狀態覆寫，故淘汰。

2. **合資格票券均等抽籤與動態 FT Safeguard（詳見 [ADR-0002](../../../docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md)）**
   - 每抽取一個名額時：
     1. 計算各組有效中獎數 `validCount[pool]` 與剩餘可用人數 `availCount[pool]`（`eligible=Y` 且無 `VALID` 亦無 `VOIDED` 紀錄者）。
     2. 計算每組實質剩餘配額 `effRemaining[pool] = Math.min(Math.max(0, quota[pool] - validCount[pool]), availCount[pool])`。
     3. 計算全體 FT 剩餘配額 `ftRemaining = sum(effRemaining[p] for FT pools)` 與尚未抽出的大獎名額 `undrawnLargeGrand = sum(max(0, p.count - validCountByPrize[p.prizeId]) for prizes where tier in {Large, Grand})`。
     4. 過濾開放組別：`allowed_tiers` 包含當前獎項 `tier`、`effRemaining[pool] > 0`，且若 `tier` 為 `Small` 或 `Medium` 並屬 FT 組別，則必須滿足 `ftRemaining > undrawnLargeGrand`。
     5. 彙整所有開放組別的未中獎可用票券，以 `Math.random`（可注入 `random` 供確定性單元測試）均等抽出 1 張票券並立即記入本批結果，再迭代下一名額。
   - 同時產出 `poolWarnings`（當 `availCount[pool] < quota[pool] - validCount[pool]` 時通知控台顯示缺人警示）。

3. **舞台對外顯示與內部層級嚴格分離，採 A/B 滿版揭曉層次（詳見 [ADR-0001](../../../docs/adr/0001-separate-display-label-from-eligibility-tier.md)）**
   - 投影舞台待機預告條保留中性 `displayLabel` 與 `itemName`；開獎揭曉覆蓋層則徹底移除 `HANA LUCKY DRAW` 眉標與 `#revealPrize` 輪次副標，僅在頂部呈現大型高對比框線 A 框（`.reveal-title-box` / `#revealTitle` 顯示 `itemName`），並為每位得獎者傳遞 `{ name, department, subItem }`（無 `subItem` 時留空隱藏 B 框），絕不在舞台 DOM 中渲染 `tier`、`pool`、`role` 或 `ticketNo`。
   - 控台專屬儀表板 API 與介面則完整顯示內部資料（各組配額、FT S/M 進度、獎項 A 主題與 B 細項摘要、含 A/B 與細項搜尋的得獎與作廢稽核紀錄、作廢重開細項提示與健康檢查結果）。

4. **雙頁面 Webpack 打包與 Express 路由／標頭隔離**
   - 更新 [product/webpack.config.js](product/webpack.config.js) 為多入口設定：`lottery`（輸出 `index.html` + `lottery.js`）與 `admin`（輸出 `admin.html` + `admin.js`），使 `npm run dev`（`webpack-dev-server` 代理 `/api/*`）與 `npm run serve` 皆能直接透過 `/` 與 `/admin.html` 存取。
   - 重構 [server/server.js](server/server.js) 中介軟體順序：靜態檔案（`express.static`）與 API 路由（`/api/*`）清楚分流，移除會把所有請求覆寫為 `application/json` 的全域 `app.all("*")` 標頭設定，確保 HTML 頁面、UTF-8 BOM CSV 範本下載（`text/csv; charset=utf-8` 附 `\uFEFF`）與 Excel 匯出（`.xlsx`）皆回傳正確 MIME Type。
   - 上傳 CSV 採用前端 `FileReader` 讀文字後以 JSON `POST /api/admin/csv/validate`（預覽＋健康檢查）與 `POST /api/admin/csv/apply`（寫入磁碟並熱重載）傳送，無需額外引入 `multer` 等檔案上傳套件，並支援 5MB body limit。

5. **雙螢幕版本號輪詢同步（`GET /api/state?view=stage|admin`）**
   - 投影舞台在待機期間每 1.5 秒輪詢 `GET /api/state?view=stage`，僅在 `stateVersion` 變更時更新畫面；若舞台處於 `animating` 或 `holding` 狀態，暫存最新 `stateVersion` 並延遲至手動淡出回到 `standby` 後再刷新「接下來抽出」提示條，避免打斷現場名單展示。
   - **替代方案**：SSE / WebSocket → 在 `webpack-dev-server` 代理與簡易內網熱點下容易遇到緩衝或斷線重連邊界問題，輕量版本號輪詢對本機 Express 幾乎零負載且最穩定。

6. **揭曉動畫拆分為「進場停留」與「人手淡出」兩階段狀態機**
   - 將舞台互動狀態明確建模為 `standby -> drawing -> animating -> lockout (300ms) -> holding -> fading -> standby`：
     - `animating` 階段執行屋頂開啟、爆發、飯糰雨、柔光遮罩（94–96% 暖米色）、滿版飯糰卡片定位、姓名／部門與 B 框（若有）浮現與脈動；所有鍵盤／點擊關閉輸入在此階段鎖定。
     - 進場結束後啟動 `300ms` 防連按緩衝（`lockout`），再切換至 `holding` 狀態無限期停留，僅於右下角絕對定位處浮現微弱返回提示（`opacity: 0.48`，佔 0px 彈性排版高度）。
     - `holding` 狀態收到 `Space`、`Enter`、`Esc` 或點擊後切換至 `fading`，執行 0.45 秒平滑淡出，完成後清理 DOM、同步最新後端狀態並恢復店員補貨循環。
   - 待機鍵盤對照：`Space / Enter` 觸發開抽、`ArrowLeft / ArrowUp` 與 `ArrowRight / ArrowDown` 呼叫 `POST /api/stage/select-prize`（或更新選取未抽獎項），徹底移除 `KeyR` 與 `KeyS`。

7. **圓角等邊三角飯糰素材與 700 人宴會廳滿版大字體排版校準**
   - 等邊三角形高寬比為 $\sqrt{3}/2 \approx 0.866$，統一將三款飯糰 SVG 的 `viewBox` 調整為 `0 0 120 104`（寬高比 `120 / 104 = 1.1538`，對應高寬比 `0.8667`），頂點與底角皆保留柔和飯糰圓角：
     - 新增 `product/src/img/onigiri-winner.svg`：無紫菜版本，專供得獎揭曉卡片使用。
     - 更新 [product/src/img/onigiri-plain.svg](product/src/img/onigiri-plain.svg)（貨架補貨）與 [product/src/img/onigiri-rain.svg](product/src/img/onigiri-rain.svg)（飯糰雨）：保留深青綠紫菜，統一為 `120x104` 圓角等邊三角輪廓。
   - 同步調整 [product/src/lottery/index.js](product/src/lottery/index.js) `drawRainSprite` 高度比例為 `size * 104 / 120` 與 [product/src/lottery/index.css](product/src/lottery/index.css) `.winner-ball` 的 `aspect-ratio: 120 / 104`。
   - 滿版得獎網格（`width: 97.6vw`）依人數（`data-layout="1|2|3|4|5|10"`）與是否含 B 框（`data-has-sub-items="true|false"`）動態決定 `--ball` 尺寸，確保在 `1280×720`、`1440×900` 與 `1920×1080` 下橫向幾乎貼邊且零垂直裁切。
   - 飯糰內文字區塊置於三角中下方寬腹區（`top: 43%` 至 `bottom: 11%`），採「**人名在上（寬度 72%）、部門名在下（寬度 84%）**」順序，並以中英字元等效寬度縮放函式 `textLengthScale` 寫入 `--name-scale` 與 `--dept-scale` CSS 變數，維持常見短名超大字級同時避免長文字跨越棕色外框。
   - 當得獎者具非空白 `subItem` 時，於 `.winner-ball` 正下方渲染獨立金色框線 B 框（`.winner-prize-box`，搭配 `--sub-scale`）；未設 `subItem` 時完全隱藏 B 框並自動放大飯糰尺寸。

## Risks / Trade-offs

- [多頁 Webpack 代理設定若用 `"*"` 可能攔截 `/admin.html` 熱更新] → `webpack.dev.js` 改為僅代理 `/api` 與 `/server/data` 至 Express `:18888`，前端 `index.html` 與 `admin.html` 皆由 devServer 正確提供並保留 HMR。
- [已開獎期間修改 `prizes.csv` 可能與既有 `prize_id` 衝突] → 上傳檢核對已有 `VALID / VOIDED` 紀錄的 `prize_id` 鎖定不可刪除、不可改 `tier`、不可將 `count` 調小於現有 `VALID` 數；僅放行未抽獎項增修與文案／順序調整。
- [極小組別因作廢人數過多導致無法湊足原定配額] → 規則引擎以 `min(remainingQuota, remainingEligible)` 動態收斂，不拋出錯誤鎖死活動，同時在 `/admin.html` 儀表板亮出配額不足警示供現場人員知悉。
- [既有 `server/cache/temp.json` 與舊 CSV 格式不相容] → 啟動時偵測新三份 CSV（`participants.csv`、`prizes.csv`、`pool_quotas.csv`）並使用新版 `server/cache/state.json`，舊檔案不混讀，避免結構錯亂。

## Migration Plan

1. 在 `server/data/` 建立符合新格式的預設範例檔 `participants.csv`、`prizes.csv`、`pool_quotas.csv`（保留原有 7 組配額結構範例，並移除對舊 `prize_items.csv` 的執行期依賴）。
2. 新版抽獎狀態改寫入 `server/cache/state.json` 與更新欄位後之 `server/cache/lottery_results.csv`；部署正式活動前於 `/admin.html` 上傳正式 3 份 CSV、確認健康檢查表全數通過即可開抽。
3. 回滾策略：所有變更皆可透過 Git 分支回退至前一版本，舊 `server/data/users.csv`、`prizes.csv`、`prize_items.csv` 若需留存備查可於實作階段確認是否移除或保留範例對照。
