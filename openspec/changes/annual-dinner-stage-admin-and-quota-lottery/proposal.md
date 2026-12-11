# Proposal

## Why

目前年度聚餐抽獎系統仍停留在「一對多獎項等級（特／一／二／三等獎）」、「固定 2 秒自動淡出得獎名單」、「投影主畫面佈滿獎項一覽與管理按鈕」，以及「僅支援簡單人數抽選、缺乏多組別配額與網頁版 CSV 上傳／範本管理」的舊有設計。為支援正式年會 700 人、7 個組別配額與正職大獎保留規則，並讓現場投影大螢幕維持無分級感且全鍵盤可控、由獨立控台處理資料上傳與現場作廢補抽，必須進行本次全面升級。

## What Changes

- **BREAKING** 抽獎領域與 CSV 資料模型收斂為 `participants.csv`、`prizes.csv`、`pool_quotas.csv` 三份設定驅動（移除舊 `prize_items.csv`），並嚴格由獎項清單最末列抽至第一列；`prizes.csv` 採「抽獎主題 A（`item_name`）＋可選細項獎品 B（`sub_items`，支援 `品名:數量|品名:數量`、單一品名或留空隱藏 B 框）」結構，搭配槽位保留式作廢回補。
- **BREAKING** 抽獎規則引擎升級為「合資格票券均等抽籤＋組別配額上限＋內部資格層級（`Small / Medium / Large / Grand`）＋動態 `FT Safeguard`」，並新增現場「作廢回補（Void & Redraw）」機制（自動重開對應細項獎品槽位）與 `VOIDED` 稽核留痕。
- 投影舞台（`/`）移除 `PRIZE CATALOG` 與 `NOW DRAWING` 控制面板，放大店鋪舞台並僅顯示精簡的「接下來抽出」提示條；支援全鍵盤操作（待機以 `Space / Enter` 開抽、方向鍵切換未抽獎項，並移除大螢幕重置快捷鍵）。
- 得獎名單揭曉畫面針對 700 人宴會廳 16:9 投影幕升級為滿版大字體排版：移除 `HANA LUCKY DRAW` 眉標與「第 N 輪」副標、改以頂部大型框線 A 框顯示抽獎主題（`item_name`）、隱藏 `Tier` 與組別身分；以接近全螢幕寬度的無紫菜圓角等邊三角飯糰（支援 1、2、3、4、5、10 人版面）呈現「人名在上、部門名在下」並依字數動態縮放字級；當得獎者具備 `subItem` 時於每顆飯糰正下方顯示獨立框線 B 框（留空時自動隱藏 B 框並放大飯糰）；貨架與飯糰雨保留紫菜並統一為圓角等邊三角比例。
- 得獎名單揭曉動畫結束後改為無限期停留，僅於右下角浮現不佔排版空間的微弱返回提示，由人手按鍵（`Space / Enter / Esc`）或點擊觸發平滑淡出回待機舞台。
- 新增獨立控台頁（`/admin.html`，不設登入密碼），提供三份 CSV 含 UTF-8 BOM 範本下載（說明 `prizes.csv` A/B 欄位）、上傳預覽與自動健康檢查表、熱重載（免重啟伺服器）、已開獎期間防呆阻擋、即時配額與 `FT Safeguard` 儀表板、含 A/B 欄位之獎項輪次與得獎作廢稽核（支援細項搜尋與作廢彈窗提示重開細項補抽）、重置、完整稽核報表匯出，並自動同步投影舞台畫面。

## Capabilities

### New Capabilities

- `quota-lottery-engine`: 跨組別資格判定、A/B 獎項與細項配發模型、組別中獎配額上限、動態 `FT Safeguard`、合資格票券均等抽籤、一人一獎與槽位保留式作廢回補（Void & Redraw）之核心抽獎與稽核規則。
- `stage-presentation`: 投影舞台純淨版面配置（移除獎項一覽與抽獎控制面板、僅顯示接下來抽出）、全鍵盤流程控制、無危險快捷鍵隔離，以及圓角等邊三角飯糰素材呈現。
- `winner-reveal-controls`: 面向 700 人宴會廳投影幕之滿版無雜訊揭曉畫面（大型頂部 A 框主題標示、無眉標／輪次副標與無分級露出）、滿版等邊三角無紫菜飯糰內「人名在上、部門名在下」動態縮放呈現、可選飯糰下方框線 B 框細項獎品顯示，以及揭曉後無限期停留與人手觸發平滑淡出。
- `admin-console`: 獨立控台頁（`/admin.html`）之三類 CSV 範本下載、上傳預覽與數學健康檢查、伺服器熱重載與已開獎防呆、即時組別配額儀表板、A/B 獎項輪次與作廢回補稽核、完整稽核匯出及與投影舞台之即時同步。

### Modified Capabilities

- None.

## Impact

- 前端舞台：[product/src/lottery/index.js](product/src/lottery/index.js)、[product/src/lottery/index.css](product/src/lottery/index.css)、[product/src/lottery/lotteryEngine.cjs](product/src/lottery/lotteryEngine.cjs) 及對應測試。
- 飯糰素材：新增無紫菜圓角等邊三角得獎飯糰 SVG，並調整 [product/src/img/onigiri-plain.svg](product/src/img/onigiri-plain.svg) 與 [product/src/img/onigiri-rain.svg](product/src/img/onigiri-rain.svg) 為一致的圓角等邊三角比例。
- 前端控台與建置：新增獨立控台頁面與腳本，更新 [product/webpack.config.js](product/webpack.config.js) 多頁輸出（或靜態頁面打包）與開發代理設定。
- 後端與資料：[server/server.js](server/server.js)、[server/help.js](server/help.js) 新增 CSV 範本下載、上傳檢核與寫入、狀態／控台同步、作廢回補及完整稽核匯出端點；[server/data/](server/data/) 遷移為 `participants.csv`、`prizes.csv`、`pool_quotas.csv`。
- 領域文件：對應 [GLOSSARY.md](GLOSSARY.md)、[docs/adr/0001-separate-display-label-from-eligibility-tier.md](docs/adr/0001-separate-display-label-from-eligibility-tier.md) 與 [docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md](docs/adr/0002-uniform-ticket-draw-with-quota-caps-and-void-redraw.md)。
