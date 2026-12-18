# 年會互動｜知識王與飯糰大暴走

本機控台負責名單、雙面卡、知識王計分及遊戲聲音。手機連點由雲端處理。
付印前先通過 P0A 及 P0B。雲端未放行時，撤下個人入口及競速 QR，改用共用 Menti 入口。

## 系統邊界

- `interaction/` 使用 Express 5，只監聽 `127.0.0.1:18890`。A3 控台開 `/`，B3 投影開 `/projection.html`。
- 不讀寫抽獎的 `server/cache/state.json` 或 `lottery_results.csv`。只有明確指定 `useFormalSnapshot: true` 才唯讀匯入 `server/data/participants.csv`。
- 資料存於倉庫外的 `%LOCALAPPDATA%\HanaMusubiInteractionData`，可用 `$env:INTERACTION_DATA_DIR` 指定。綵排與正式場分開存放。
- `interaction/cloud/` 在 Cloudflare Workers Free 使用單一 SQLite Durable Object（`RaceRoom`）。六隊共用同一房間及封盤時間。
- 手機以 HMAC-SHA-256 簽署的假名化席位憑證（`teamId.seatNonce.ver`）入場。競賽不向雲端傳送個人資料，勿記錄完整憑證或連線網址。
- 靜態資產由 `interaction/cloud/public/_headers` 設定 CSP、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff` 及 `Referrer-Policy: no-referrer`。

## Windows PowerShell 5.1 快速開始

在倉庫根目錄執行，先把尖括號連內容換成實際值。兩個套件均列明 `engines.node >=22.0.0`。
測試用內置 `node:sqlite`，建議 Node 24 或 22.13+。

```powershell
npm --prefix interaction ci
npm --prefix interaction/cloud ci
npm --prefix interaction test
npm --prefix interaction/cloud test
```

在第一個視窗指定全新綵排資料夾。按[開機及分窗](docs/operator-interaction-runbook.md#開機及分窗)第 4 步用 `icacls` 收緊 NTFS ACL，核對後才啟動及填入密鑰。

```powershell
$env:INTERACTION_DATA_DIR = '<綵排互動目錄>'
```

```powershell
npm --prefix interaction start
```

如需本機 Worker，在另一視窗按 P0B 手冊準備獨立測試密鑰，再啟動開發服務（連接埠 `8787`）。

```powershell
npm --prefix interaction/cloud run dev
```

### 單機遮擋及抽獎鍵盤鎖

只在隔離綵排執行。依[單機三道閘](docs/operator-interaction-runbook.md#單機三道閘)先驗鍵盤鎖及十次切換，再解鎖、關閉原 B1，讓測試接管投影。

```powershell
npm --prefix interaction run drill:occlusion -- --duration-sec 600 --switch-interval-sec 60 --out "$env:TEMP\occlusion.json"
```

要求 `leaseDrops=0`、`renderStalled=0`、急停有效、抽獎紀錄不變。六窗實機再驗，失敗改用雙機。

## 付印、試聲與匯入

- **雙面卡**　鎖名單（`ROSTER_LOCK`）前先凍結並核對 HTTPS Worker Portal 入口、Menti 網址、簽卡 HMAC 及管理密鑰。印後不可更換入口或簽卡密鑰。
  所有參加者及現場補登的上卡欄位均須通過 `cardSafety.mjs`，遇 `422 UNSAFE_CARD_OUTPUT` 即停印。
  卡面、投影及口播禁用內部資格組別、層級、抽獎票號、員工編號及分級字眼，見 [ADR-0001](../docs/adr/0001-separate-display-label-from-eligibility-tier.md)。
  `GET /api/interaction/cards/print` 要求先鎖定名單（`ROSTER_LOCK`），未鎖定時回覆 `409 ROSTER_NOT_LOCKED`。
- **B3 粵語聲帶**　依 `interaction/audio/manifest.json` 備齊 **13 / 13** 段無分級字眼的提示（離線 CC0 `hk-qwen3-tts` 或自錄）。
  單聲道 WAV／MP3 逐段配平至 **`-16.0 LUFS / -1.0 dBTP`**，確認零削波後放入 `$env:INTERACTION_DATA_DIR\audio`，備援為 `interaction/audio/`。
  在 A3「重新檢查」核對 `13 / 13`，逐段試播，以 `setSinkId` 選輸出並完成[PA 試聲](docs/operator-interaction-runbook.md#b3-試聲及交接)。
- **Mentimeter XLSX**　上載及下載資料夾監看均檢查 ZIP 檔頭，並在實際解壓 Deflate 串流時限制解壓大小（64 MiB）及壓縮比（100:1）。遇偽報大小的 Deflate 炸彈或超限檔案即拒收，上載回 HTTP `422 XLSX_UNSAFE_ARCHIVE`，期間 A3「立即靜音」維持暢通。

## 700 席雲端預算與復原

本機純 Node SQLite DO 壓測基線涵蓋 700 席， `race`、`charge`、`coop` 各一局。

- 總寫入 **`252` 行**（`135` 次 SQLite 寫入 ＋ `117` 次 Alarm 寫入），佔 Free 每日 100,000 行的 **`0.252%`**、P0B 5,000 行門檻的 `5.04%`。
- DO 計費請求 **`2,899` 次**（每日 100,000 次的 `2.899%`）。WebSocket 收批期間 **0 次 SQLite 寫入**，**0 個次級索引**。
- Alarm 中位耗時 `0.869 ms`，封盤 `6.9–8.1 ms`。正式上線前仍須在獨立測試帳戶完成遠端 P0B 及 08:00 HKT Dashboard 核數。

DO 從 SQLite 檢查點冷重啟後，`RaceCore` 依各隊鎖定分母、單批及單局上限與未撤銷席位，以整數精確計算遺失批次的最大分數波動。
若可能改變名次、同分或合作解鎖，回合自動進入 `ABORTED`，標記 `abortReason: "RECOVERY_SCORE_SWING_UNSAFE"`。
發布會被拒（HTTP `409`）。保留稽核，切勿宣布臨時勝方，另開新局或轉後備玩法。

## 停機備份及 PDPO 三處清理

在 A3 原視窗停機，核對 `$env:INTERACTION_DATA_DIR`，備份到倉庫外的空白受限目錄並驗證。

```powershell
node interaction/scripts/interactionBackup.mjs create --out "<受限備份目錄>\Backup01"
node interaction/scripts/interactionBackup.mjs verify --from "<受限備份目錄>\Backup01"
```

完場停用憑證。依 PICS 在會後 **14–30 日** 內逐處清理並簽記日期、範圍及負責人。

1. **本機及副本**　停機並由兩人核對路徑及負責人後才執行下方不可復原的清理。保留簽署收據，另清備份、匯出、還原副本及印件。
2. **Mentimeter**　刪除簡報、場次、回應及匯出，核對保留安排。
3. **Cloudflare**　撤銷密鑰，清除 DO 狀態及可識別日誌。`reset` 不會清除撤銷紀錄。

```powershell
node interaction/scripts/interactionBackup.mjs purge --data-dir "$env:INTERACTION_DATA_DIR" --confirm-owner "<實際負責人>" --out-receipt "<受限目錄>\purge-receipt.json"
```

## 相關文件

- [控台及影音綵排操作卡](docs/operator-interaction-runbook.md)
- [P0B 飯糰大暴走壓測手冊](docs/p0b-runbook.md)
- [P0A 知識王 XLSX 核對表](docs/p0a-test-checklist.md)
- [ADR-0004 獨立互動與雲端競賽架構](../docs/adr/0004-isolated-interaction-and-cloud-race.md)
- [主抽獎現場操作卡](../docs/operator-card.md)、[Windows 啟動指引](../docs/start-show.md)、[場次備份與還原](../docs/event-backup.md)
