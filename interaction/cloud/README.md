# 飯糰大暴走｜Cloudflare Free 部署與當值手冊

正式演出在獨立 Cloudflare Free 測試帳戶完成遠端 700 連線 P0B 壓測與 08:00 HKT 配額核對前，維持 **No-Go**。

## 單一房間與入口

[wrangler.toml](wrangler.toml) 定義單一 Worker `hana-musubi-p0b`，由 `[assets]` 綁定 `ASSETS` 至 `./public`。
六隊共用一個 SQLite Durable Object（DO），`RACE_ROOM` → `RaceRoom`，預設 `ROOM_NAME = "annual-dinner"`。
首次遷移用 `v1`、`new_sqlite_classes = ["RaceRoom"]`。同場所有連線必須沿用同一房名。

| 入口 | 驗證與回應 |
| --- | --- |
| `GET /ws/player?token=<簽署憑證>` | Worker 檢查 `Origin`，來源不符或嚴格模式下缺少標頭回 `403 FORBIDDEN_ORIGIN`。以 HMAC-SHA-256 驗證化名載荷 `teamId.seatNonce.ver`，無效回 `401`。缺少 `Upgrade: websocket` 回 `426`。 |
| `GET /api/public/state` | 免登入唯讀快照，無個人資料。發布前 `sealedResult` 為 `null`。回傳 `Cache-Control: no-store` 及 `X-Content-Type-Options: nosniff`。 |
| `GET /api/admin/snapshot` | 管理員查閱封盤結果、連線及用量。 |
| `POST /api/admin/{round,countdown,publish,abort,reset,revoke}` | JSON 必填 `opId`。重試沿用原值及內容，重用同一值但更改指令或內容回 `409 OP_ID_REUSED`。JSON 請求本文上限為 **64 KB**，超額回 `413`。 |
| `/*` | 靜態入口由 `[assets]` 提供，套用 [public/_headers](public/_headers)。 |

Worker 重建升級請求，除 `Upgrade` 外只傳自建的 `X-Seat` 至房間，捨棄查詢字串、Cookie 及客戶端身分標頭。
所有管理入口均以固定時間比較方式核對 `Authorization: Bearer <管理密鑰>`，不符回 `401`。

## 本機開發與密鑰

從專案根目錄用 Windows PowerShell 5.1 逐行執行，先替換角括號佔位符，任何一步失敗即停。
`engines.node` 要求 `>=22.0.0`。測試使用內置 `node:sqlite`，建議 **Node 24** 或 **Node 22.13+**，毋須額外旗標。

每個環境獨立產生兩把 32 位元組隨機密鑰，以十六進制儲存，每行一個 `名稱=值`。
`PLAYER_HMAC_SECRET` 只供簽卡及驗卡，`ADMIN_BEARER_SECRET` 只供管理 API。
在無錄影、無轉錄的私密終端執行下列指令兩次，每把密鑰各取一次輸出。

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

本機放在 `interaction/cloud/.dev.vars`（Git 已忽略，切勿提交）。測試帳戶及正式帳戶各用專案外不同的受限 `.env` 檔。
密鑰不得寫入 `wrangler.toml`、命令歷史、截圖或日誌。先在受限 NTFS 目錄建立空檔，再收緊 ACL。

```powershell
$secretFile = "<受限目錄>\cloud.env"
New-Item -ItemType File -Path $secretFile -ErrorAction Stop
icacls $secretFile /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:F" "*S-1-5-18:F" "*S-1-5-32-544:F"
icacls $secretFile
```

確認只有操作員、SYSTEM 及 Administrators 可存取後，才填入兩項密鑰。本機開發視窗保持運行於連接埠 `8787`。

```powershell
npm --prefix interaction/cloud ci
npm --prefix interaction/cloud test
npm --prefix interaction/cloud run dev
```

## Wrangler 部署與來源設定

另開視窗，先用 `whoami` 核對獨立 Cloudflare Free 測試帳戶，再部署模擬席位環境。

```powershell
Push-Location interaction/cloud
.\node_modules\.bin\wrangler.cmd whoami
Pop-Location
npm --prefix interaction/cloud run deploy -- --secrets-file "<受限目錄>\cloud.env"
```

**`REQUIRE_WS_ORIGIN = "1"`（P0B 壓測通過後、正式演出前必開）**。只在非瀏覽器 Node 壓測期間可省略。
核對正式帳戶及專用密鑰檔，每次正式部署均帶上以下旗標。

```powershell
npm --prefix interaction/cloud run deploy -- --var REQUIRE_WS_ORIGIN:1 --secrets-file "<受限目錄>\cloud.env"
```

- `REQUIRE_WS_ORIGIN="1"` 要求每次升級都帶有規範化且符合設定的 `Origin`，防止跨站 WebSocket 劫持。缺少或不符均回 `403 FORBIDDEN_ORIGIN`。
- `ALLOWED_WS_ORIGINS` 選填。預設只接受同源請求。設定後只接受清單內的來源，請以逗號分隔獲批的規範化 HTTPS 來源，不含路徑。
- `ADMIN_OPS_MAX_ROWS` 選填，限制 `admin_ops` 保留的紀錄行數，預設為 `500`。

## 靜態安全標頭與流量限制

核對靜態頁回應是否與 [public/_headers](public/_headers) 的 `/*` 規則一致。

```text
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: no-referrer
```

- **管理入口**　Worker 在轉送至 DO 前檢查 `/api/admin/*` 的 JSON 請求本文，超過 **64 KB**（65,536 位元組）即回 HTTP `413`。
- **每席 WebSocket 限流**　令牌桶允許突發 `12` 次，每秒補 `2` 枚令牌。違規達 `3` 次即關閉連線（`1008 RATE_LIMITED`），無效訊框達 `5` 個亦關閉連線（`1008 TOO_MANY_INVALID_FRAMES`）。
- **重連與接管**　每席 30 秒內最多重連 10 次，超限冷卻 10 秒。新連線接管時舊連線收到 `4009`，撤銷憑證時受影響的連線收到 `4003`。

## 700 席 SQLite 預算與放行

帳戶每日 **08:00 HKT（00:00 UTC）** 重設額度。綵排、重賽及正式演出共用全帳戶當日餘額。
以下為本機純 Node SQLite 壓測基線，涵蓋 `race`、`charge`、`coop` 各一回合，共 700 席。

| 三回合合計 | 基線 | Cloudflare Free 每日佔比 |
| --- | --- | --- |
| SQLite `rowsWritten` | **`252` 行**（`135` 次 `sqliteWrites` ＋ `117` 次 `alarmWrites`） | 100,000 行的 **`0.252%`**，佔 P0B 5,000 行門檻的 `5.04%` |
| DO 計費請求 | **`2,899` 次**，保守計入 `alarmSkips` | 100,000 次的 **`2.899%`** |

基線在 WebSocket 收批期間有 **0 次 SQLite 寫入**、**0 個次級索引**，靜止大廳只在狀態變更時寫檢查點。
Alarm 中位數 `0.869 ms`、最長 `32.994 ms`，封盤 `6.9–8.1 ms`。
本機純 Node 壓測只反映架構餘量。

**Go** 須按 [P0B 飯糰大暴走壓測手冊](../docs/p0b-runbook.md) 在遠端 Free 測試帳戶實跑 700 條同時 WebSocket 連線及重賽。
留存測前、測後及 08:00 HKT 重設後的 Dashboard 差額，確認全日餘量及所有防護均達標。

## 冷啟復原與中止

DO 從 `kv_checkpoint` 重載後，先核對已確認批次並補送缺批。封盤時 `RaceCore` 以 `BigInt` 精確計算最壞分數上下界，
按鎖定分母、未撤銷席位、每批 `maxTapsPerBatch`（100）及每局 `maxTapsPerRound`（600）推算。

- 未寫入檢查點的批次只要可能改變排名、平手或 `coop` 解鎖，該局必定進入 `ABORTED`，持久保存並在快照顯示 `abortReason: "RECOVERY_SCORE_SWING_UNSAFE"`。
- 此時 `POST /api/admin/publish` 回 HTTP `409`，公開狀態不列勝方。**切勿宣讀暫時領先隊伍。**
- 若單一離線席位即使補足最高點擊數也無法改變結果，可正常封盤，經管理員發布後由 `SEALED` 轉為 `PUBLISHED`。

## 散場後 14–30 天內完成 PDPO 清理

散場立即停用生效中的憑證，封存已遮蔽敏感資料的最終 Dashboard 用量截圖。依 PICS 在 **14–30 天內** 完成以下三項，由 Data Owner 與 Reviewer 共同簽核。

1. **撤銷密鑰**　逐一核對測試及正式帳戶與 Worker，透過 Cloudflare Dashboard 或以下指令刪除兩把密鑰，並清除本機密鑰副本。

```powershell
Push-Location interaction/cloud
.\node_modules\.bin\wrangler.cmd secret delete PLAYER_HMAC_SECRET
.\node_modules\.bin\wrangler.cmd secret delete ADMIN_BEARER_SECRET
Pop-Location
```

2. **清除 DO 狀態與日誌**　`POST /api/admin/reset` 不會清除 `revocations` 撤銷紀錄或既有 `admin_ops` 紀錄。依保留政策用 `wrangler delete` 或 Dashboard 移除活動專用 Worker，另核實 `RaceRoom` SQLite 儲存空間已刪除。核對供應商日誌保留期。`/ws/player?token=...` 含席位憑證，嚴禁保留完整網址或原始請求日誌。
3. **三處齊清**　連同本機 `interactionBackup.mjs purge`、Mentimeter 簡報及匯出檔刪除紀錄一併簽記，見[停機、復原與 PDPO 三處清理](../docs/operator-interaction-runbook.md#停機復原與-pdpo-三處清理)。

## 相關文件

- [P0B 飯糰大暴走壓測手冊](../docs/p0b-runbook.md)
- [控台及影音綵排操作卡](../docs/operator-interaction-runbook.md)
- [ADR-0004 獨立互動與雲端競賽架構](../../docs/adr/0004-isolated-interaction-and-cloud-race.md)
- [ADR-0001 舞台與資格層級分離](../../docs/adr/0001-separate-display-label-from-eligibility-tier.md)
