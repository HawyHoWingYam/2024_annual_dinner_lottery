---
status: accepted
---

# 獨立互動服務與 Cloudflare 單一 SQLite Durable Object 六隊競賽

我們決定將年會問答、遊戲卡及互動投影放在獨立的 `interaction/` 服務。手機連點競賽由 `interaction/cloud/` 的單一 **RaceRoom** 統一計時及封盤。主抽獎系統毋須啟動任何互動服務即可完成整場演出。

## Decisions

1. **本機獨立互動服務與倉庫外持久化**：
   - Node.js ≥ 22 及 Express 5 只監聽 `127.0.0.1:18890`。`Host` 限本機，若有 `Origin` 必須與 HTTP 主機及連接埠相符，違規回覆 `403 LOCAL_ONLY`。回應設 CSP、`no-store`、`no-referrer` 及 `nosniff`。
   - Windows 預設資料夾為 `%LOCALAPPDATA%\HanaMusubiInteractionData`，可用 `INTERACTION_DATA_DIR` 指定。`outsideRepo()` 核對實際路徑，拒絕倉庫內位置及不安全連結。寫入先用暫存檔、fsync、保留 `.bak` 再改名。操作員以 `icacls` 收緊 NTFS ACL，停機後另用 `interactionBackup.mjs` 建立及核驗 SHA-256 備份。
   - A3 控台（`/`）與 B3 獨立投影（`/projection.html`）經 SSE `/api/interaction/events` 同步。A3 可開關遊戲聲及選擇 PA，B3 解鎖後透過 `setSinkId` 指定輸出。
   - 本機匯入 Mentimeter XLSX，以整數 `Score500` 計算加權排名。六位遊戲碼含 Damm 檢核碼。雙面卡用可列印 HTML 及 SVG 二維碼，`cardSafety.mjs` 按 [ADR-0001](./0001-separate-display-label-from-eligibility-tier.md) 攔截內部資格、票號及分級字眼。
2. **Cloudflare Workers Free 單一 SQLite Durable Object 競賽架構**：
   - `RACE_ROOM` 綁定 `RaceRoom`（`new_sqlite_classes=["RaceRoom"]`），以 `ROOM_NAME="annual-dinner"` 定位同一房間。`red`、`orange`、`yellow`、`green`、`blue`、`purple` 共用一個時鐘。倒數時凍結席位及各隊 `denom = max(activeCount, minTeamDenom)`。`race` 比人均連點，`charge` 比最早達標批次，`coop` 合計六隊進度，毋須排名。
   - 手機每 5 秒交一批，預設 `durationMs=30000`、`graceMs=3000`、`maxTapsPerBatch=100`、`maxTapsPerRound=600`。起跑後第 33 秒封盤。三局活動的 Worker 請求、計費 DO 請求及 SQLite 寫入預算各少於 5,000，另以寫入少於 1,500 行為目標。
   - SQLite 以 `kv_checkpoint`、`revocations`、`admin_ops` 保存進度、撤銷下限及管理回執。重試沿用同一 `opId` 保持冪等。補卡只可提高 `minVer`，舊連線以 `4003` 關閉。收到雲端撤銷 ACK 後才可交出新卡，列印成功並不足夠。
   - DO 從檢查點復原後，在封盤前按各隊鎖定分母、單批與單局上限精確評估未回補批次的最大分數波動（已撤銷席位不計入）；只要遺失批次在數學上可能改變勝出者、名次排序或 coop 達標狀態，便自動中止（ABORTED，RECOVERY_SCORE_SWING_UNSAFE），禁止靜默宣佈不確定名次或暫定勝方。
3. **主抽獎狀態零耦合與雲端個人資料邊界**：
   - 互動服務完全不讀寫 `server/cache/state.json` 或 `lottery_results.csv`。唯一名單橋樑是操作員明確選用 `useFormalSnapshot: true`，以 UTF-8 唯讀匯入 `server/data/participants.csv`。
   - 競賽協定不傳送姓名、部門、員工編號、抽獎票號、資格組別、層級或抽獎狀態。玩家以 `teamId.seatNonce.ver` 加截短至 96 位元的 HMAC-SHA-256 簽章識別。Worker 驗證後重建 `X-Seat`，不向 DO 轉交 Cookie 或原查詢字串。`PLAYER_HMAC_SECRET` 與 `ADMIN_BEARER_SECRET` 分開保管。
   - 單機切窗前啟用 Draw Key Lock「鎖定舞台鍵盤」。`Shift+X` 只會立即截停 B1 的混音、隱藏角色及對白，並靜音及暫停舞台影片。B2 及 B3 必須各自停聲。
4. **離線降級與獨立可用不變量**：
   - 互動服務、場地網絡、Mentimeter 或 Cloudflare 缺席或失效，主抽獎、頒獎、Video Deck 及[離線 AI MC](./0003-dual-repo-aimc-live2d-and-multilingual-tts.md) 仍可運作。本機互動服務可離線處理已有 XLSX、已存排名、A3／B3、`local-sim` 綵排及本機聲帶。
   - 正式雲端賽果只可由 `SEALED` 明確發布至 `PUBLISHED`，沒有手動改判。未完局切換後備須明確指定 `abortActive: true`。若未能確認雲端中止，先記錄 `pendingCloudAbortRoundId` 並禁止發布該局，復線後對帳。現場有網絡可改玩 `menti-100-points`，斷網則用 `offline-easter-egg` 或真人問答。

## Considered Options

- **併入 `server/server.js` 及抽獎狀態檔**：問答匯入、補卡及還原備份都會擴大正式抽獎的故障範圍。
- **上傳員工名單或票號核身**：競賽只需辨別席位及版本，無須把名單對照表交予雲端。
- **每隊獨立 DO**：跨房間協調倒數、分母及截止時間，難以一次封盤及復原。
- **斷線自動採用暫時排名或人手定勝負**：未確認的最後一批連點足以改變結果，亦無法重現判決。

## Consequences

- 操作員須分開備份、還原及試音，按[互動操作卡](../../interaction/docs/operator-interaction-runbook.md)演練單機遮擋、實體 PA 靜音及返回 B1 後核對再解鎖。
- 假名憑證仍可關聯連線及遊戲活動。`/ws/player` 查詢字串含憑證，禁止保留完整網址或原始請求日誌。限制名單、卡片、密鑰及備份的讀取權，按期清理。
- 維護時須同步測試本機模擬與雲端規則、重試、補卡、重啟及中止。正式雲端部署維持 **No-Go**，直至按 [P0B 手冊](../../interaction/docs/p0b-runbook.md)在獨立測試帳戶完成遠端單房 700 人三模式及重賽，通過故障演練、延遲及帳戶用量驗收。

## 實作補充與強化（2026 綵排前加固）

- **補卡。** `reissueCard()` 分三步處理。先在 `store.withLock` 內記錄待辦，解鎖後向雲端撤銷舊卡，再上鎖核對回執並提交。鎖內沒有網絡 I/O。回執須符合原 `opId` 且 `minVer >= targetVer`。已完成的 `reissueOpIds` 保留作重試去重。
- **切換與排名。** `cloudBaseUrl` 來源改變時，`raceService` 清除沿用的 `adminBearerSecret`，本機與雲端資料源以原子方式切換。`RaceRoom` 以 `BigInt` 精確處理恢復結算，拒絕不安全的分差（`RECOVERY_SCORE_SWING_UNSAFE`）。問答投影在記憶體快取，鎖定排名時綁定名冊參賽資格。
- **雲端靜態頁。** [interaction/cloud/public/_headers](../../interaction/cloud/public/_headers) 設定 CSP、`X-Frame-Options: DENY`、`nosniff` 及 `Referrer-Policy: no-referrer`。
- **B3 聲帶。** 設定 `HF_HUB_OFFLINE=1` 後，可用 `hk-qwen3-tts` 及 CC0 粵語素材離線製作[清單](../../interaction/audio/manifest.json)內全部 13 段 PA 提示音。`audioService.mjs` 逐項檢查檔案是否可用。B3 以 `setSinkId` 選擇輸出，裝置重新插拔後經 `devicechange` 重新偵測，須核實實體 PA 出聲。
