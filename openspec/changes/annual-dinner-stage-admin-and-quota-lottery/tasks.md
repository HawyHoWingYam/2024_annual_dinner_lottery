# Tasks

## 1. 核心規則引擎與預設 CSV 資料模型

- [x] 1.1 在 `server/data/` 建立新版三份預設範例 CSV（`participants.csv`、`prizes.csv`、`pool_quotas.csv`，對應 7 組配額與 `Small/Medium/Large/Grand` 結構）並撰寫 CSV 解析與 UTF-8 BOM 範本產生工具，透過單元測試驗證表頭、欄位解析與 BOM 輸出正確
- [x] 1.2 重構 `product/src/lottery/lotteryEngine.cjs` 實作設定檔健康檢查表（唯一票號、組別對應、人數 ≥ 配額、FT 保留與總獎數一致性）、合資格票券均等隨機抽籤、動態 `FT Safeguard`、最末列至第一列選獎邏輯與作廢回補配額計算（含極小組別可用人數不足警示），並以 `npm --prefix product test` 驗證覆蓋 700 人／250 獎／多筆作廢補抽與邊界情境的單元測試全數通過

## 2. 後端權威狀態、控台 API 與稽核匯出

- [x] 2.1 重構 `server/server.js` 與 `server/help.js`：修正靜態路由與 API 路由之 `Content-Type` 隔離、改以 `server/cache/state.json` 保存版本化抽獎狀態（含 `VALID / VOIDED` 紀錄與 `selectedPrizeId`），並實作 `GET /api/state?view=stage|admin`、`POST /api/draw`、`POST /api/stage/select-prize`、`POST /api/admin/void`、`POST /api/admin/reset`，透過後端 API 測試驗證雙畫面狀態一致、作廢回補與防重複中獎
- [x] 2.2 實作 CSV 範本下載（`GET /api/admin/csv/template/:kind`）、上傳預覽檢核（`POST /api/admin/csv/validate`）、套用熱重載（`POST /api/admin/csv/apply`，含已開獎阻擋覆蓋參加者／配額及安全更新未抽獎項）與完整稽核報表匯出（CSV UTF-8 BOM 與 Excel `.xlsx`，含 `VOIDED` 留痕），並透過自動化測試驗證檢核阻擋、免重啟熱更新與匯出欄位完整性

## 3. 飯糰等邊三角素材與投影舞台重構

- [x] 3.1 新增無紫菜之圓角等邊三角得獎飯糰 `product/src/img/onigiri-winner.svg`（`viewBox="0 0 120 104"`），並同步將 `product/src/img/onigiri-plain.svg` 與 `product/src/img/onigiri-rain.svg` 調整為保留紫菜之圓角等邊三角比例，同時校準 `drawRainSprite` 寬高比與 `.winner-ball` `aspect-ratio`，檢查三處素材呈現無變形
- [x] 3.2 重構 `product/src/lottery/index.js` 與 `product/src/lottery/index.css` 投影舞台：移除 `PRIZE CATALOG` 與 `NOW DRAWING` 面板、放大店鋪舞台並新增精簡「接下來抽出」提示條（支援補抽標示、絕不顯示 `tier` 與組別）；實作待機鍵盤控制（`Space/Enter` 開抽、方向鍵切換未抽獎項，移除 `R`/`S` 危險快捷鍵）及版本號輪詢自動同步（展示期間延遲套用），以瀏覽器實測確認操作與同步正確
- [x] 3.3 重構揭曉畫面與兩階段動畫狀態機：主標（原「好運出爐」）改為 `item_name`、副標顯示無分級感中性標籤（隱藏 `tier`）、飯糰卡片改用無紫菜等邊三角並於內部呈現「部門＋姓名」（移除底部獎品名且維持 1/2/3/4/5/10 人版面可讀性）；進場動畫播畢加約 0.3 秒防誤觸緩衝後無限期停留，待人手按 `Space/Enter/Esc` 或點擊才平滑 fade out 回待機，於瀏覽器驗證 1/5/10 人版面與手動淡出流程

## 4. 獨立控台頁（`/admin.html`）與雙頁建置

- [x] 4.1 更新 `product/webpack.config.js` 與 `product/webpack.dev.js` 支援 `index.html` 與 `admin.html` 雙入口建置及 `/api` 開發代理，並驗證 `npm --prefix product run build` 正確輸出兩頁與所有靜態素材
- [x] 4.2 實作控台頁 `product/src/admin/`（`/admin.html`，免登入）：包含三類 CSV 範本下載與上傳預覽＋健康檢查表、即時 7 組配額與 `FT Safeguard` 儀表板（含缺人警示）、獎項進度與指定下一輪獎項、得獎紀錄清單含二次確認「作廢」與一鍵設為補抽、重置（二次確認）與 CSV/Excel 稽核報表匯出，透過實際操作驗證全流程可用且不需重啟伺服器

## 5. 端對端雙螢幕整合驗證

- [x] 5.1 啟動整合伺服器同時開啟 `/`（投影舞台）與 `/admin.html`（控台頁），匯入 700 人／7 組配額／`Small->Medium->Large->Grand` 測試 CSV 完成完整驗證：檢查健康檢查表、全鍵盤開抽與手動淡出、無分級文案與無紫菜等邊三角部門＋姓名呈現、現場於名單停留期間在控台作廢缺席者並於大螢幕補抽，以及最終稽核報表之配額精準度與 `VOIDED` 留痕

## Workflow follow-up

- 實作並完成所有任務驗收後，依專案流程歸檔此 OpenSpec change（並視情況同步歸檔已完成之舊 change `lottery-winner-riceball-sizes-and-shop-background`）。
- 驗證歸檔後的 `openspec/specs/` 內容完整一致。
