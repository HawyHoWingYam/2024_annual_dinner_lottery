# P0B 驗收｜飯糰大暴走

**只用獨立 Cloudflare Free 測試帳戶及模擬席位。** 更改 Worker 名稱、場次或 namespace 仍會共用帳戶額度。先核對帳戶 ID、方案及用量，測試期間停用其他流量。全程只用一個 `RACE_ROOM`、同一個 `ROOM_NAME`，六隊共用一次封盤。未完成雲端實測，維持 **No-Go**。

## 1　準備及本機預演

在 repo 根目錄用 Windows PowerShell 5.1 執行。`interaction/package.json` 及 `interaction/cloud/package.json` 均列明 `engines.node` 為 `>=22.0.0`。兩組測試用內置 `node:sqlite`，建議用 **Node 24**，或用 **Node 22.13+**，毋須額外旗標。Node 22.5–22.12 須加 `--experimental-sqlite`。

1. 本機及雲端各準備一對不同的隨機密鑰。每把可用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 產生。`PLAYER_HMAC_SECRET` 只供簽卡及驗卡，`ADMIN_BEARER_SECRET` 只供管理。
2. 本機在 `interaction/cloud/.dev.vars` 每行填一個 `名稱=值`，切勿提交。雲端測試用另一個受限的 repo 外 `.env` 檔，只放上述兩項。勿在 TOML、命令歷史、截圖或報告放密鑰。`/ws/player` 的查詢字串有憑證，勿保留完整網址或原始請求日誌。[本機設定](https://developers.cloudflare.com/workers/local-development/environment-variables/)
   - Windows NTFS 不能靠 POSIX `0o600` 隔離用戶。寫入前按[操作卡「開機及分窗」第 4 步](operator-interaction-runbook.md#開機及分窗)設定 `$dataDir`（預設 `%LOCALAPPDATA%\HanaMusubiInteractionData` 或自訂 `$env:INTERACTION_DATA_DIR`），執行 `icacls $dataDir /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"`。repo 外的單一 `.env` 檔先建空檔，再用同一指令，把 `$dataDir` 換成檔案路徑，三處 `:(OI)(CI)F` 均改為 `:F`。核對只限操作員、SYSTEM 及 Administrators。
3. 第一個視窗執行以下指令，保持服務運行。

```powershell
npm --prefix interaction test
npm --prefix interaction/cloud test
npm --prefix interaction/cloud run dev
```

第二個視窗先快測，再移除 `--fast`，以 5 秒倒數、30 秒連點及 3 秒寬限重跑。確認目前環境沒有同名舊密鑰覆蓋 `--env-file`。

```powershell
node --env-file=interaction/cloud/.dev.vars interaction/scripts/p0b-loadtest.mjs --url http://127.0.0.1:8787 --players 700 --rounds 3 --mode race --zero-team --fast
```

若 Windows 阻擋測試子程序，可用 `node --test --test-isolation=none interaction/test/*.test.mjs`。快測只驗流程，不能取代正式時序。

## 2　部署至測試帳戶及實跑

把 `$env:P0B_TEST_SECRETS` 設為上述雲端測試檔的絕對路徑。先用本機 Wrangler 核對帳戶，必要時以測試帳戶登入。確認無誤才部署。[Worker 密鑰設定](https://developers.cloudflare.com/workers/configuration/secrets/)

```powershell
Push-Location interaction/cloud
.\node_modules\.bin\wrangler.cmd whoami
Pop-Location
npm --prefix interaction/cloud run deploy -- --secrets-file "$env:P0B_TEST_SECRETS"
```

將 `$origin` 改為剛部署的 HTTPS 網址。依次跑三種模式，每次一回合，合計為一場三回合。再以相同模式重賽，另計用量。已將兩把密鑰安全載入環境時，也可用 `npm --prefix interaction run p0b:load --` 加相同參數。

```powershell
$origin = 'https://hana-musubi-p0b.<測試子域>.workers.dev'
foreach ($mode in 'race','charge','coop') {
  node --env-file="$env:P0B_TEST_SECRETS" interaction/scripts/p0b-loadtest.mjs --url $origin --players 700 --rounds 1 --mode $mode --zero-team --json --out "$env:TEMP\p0b-$mode.json"
  if ($LASTEXITCODE -ne 0) { throw "P0B 未通過 $mode" }
}
```

- 在 iPhone／Android 掃測試卡 `/#t=<簽署憑證>&c=583723&m=<已編碼的 Menti HTTPS 連結>`。兩邊都試鎖屏、重載及返回 Menti。
  - Safari／Chrome 用 `history.replaceState` 清除網址片段，複製貼上須為連續六位數字，剪貼簿受限時可手輸。只有按「進入飯糰大暴走」才開 WebSocket。
  - 微信內置瀏覽器（`MicroMessenger`／`WeChat`）應顯示 `#browserHint` 提示「請按右上角『⋯』選擇『在瀏覽器 / Safari 開啟』」，刻意保留 `#t=...`。轉到 Safari／系統瀏覽器後才清除片段，核對仍見原卡。
- 用開發者工具核對 `[assets]` 按 `interaction/cloud/public/_headers` 為 `/`、`/index.html`、`/app.js`、`/styles.css` 加上四個回應標頭。逐項查 `Content-Security-Policy`（`connect-src 'self' ws: wss:`）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`。確認無 CSP 錯誤阻擋樣式、腳本或 `/ws/player` 連線。
- A3「授權掃描 PA 裝置」及 B3 拔插後的 `devicechange` 復原，按[操作卡「B3 試聲及交接」](operator-interaction-runbook.md#b3-試聲及交接)綵排。
- 管理請求帶 `Authorization: Bearer <管理密鑰>`。`GET /api/admin/snapshot` 查狀態，`POST /api/admin/{round,countdown,revoke,publish,abort,reset}` 用 JSON，每個操作用新 `opId`，遺失 ACK 要用原內容及原編號重試。開局填全新 `roundId` 及 `mode`，後續操作帶同一 `roundId`。補發填 `seatNonce` 及提高後的 `minVer`，收到 ACK 才交新卡。先中止未完成回合，才可重開。`reset` 不會清除撤銷紀錄。
- 另開模擬回合，第一批確認後等候一次檢查點，重啟本機服務並沿用原 SQLite。重連核對 `confirmedTaps`、`ackedSeqs`，重送未確認批次。最後約一秒的記憶體批次可能遺失。不要在壓測期間手動操作同一房間。
- **冷重啟判定**　從 SQLite 檢查點復原後，`RaceCore` 在封盤時按各隊鎖定分母、`maxTapsPerBatch`、`maxTapsPerRound` 及未撤銷席位，以 `BigInt` 精確計算未存檔批次的最大分數波動。分開驗以下兩例。
  1. 若可能改變名次、同分或 `coop` 解鎖，須自動轉為 `ABORTED`。重讀快照核對已保存並回傳 `abortReason: "RECOVERY_SCORE_SWING_UNSAFE"`，公開狀態不得宣告勝方或外露席位資料。查 A3 回合狀態及 `RACE_ABORTED` 稽核，試 `publish` 須回 HTTP `409`。另試手動中止後亦不能發布。
  2. 只有一席離線，即使補足其可用上限仍不影響結果，核對 `SEALED` → `PUBLISHED`，並比對獨立核算結果。

## 3　08:00 HKT 查額度及放行

**本機 700 席預算基線**　純 Node SQLite 模擬單一 `RaceRoom` + `RaceCore`，700 席，`race`、`charge`、`coop` 各一局，以下為三局合計，不含重賽。

| 指標 | 本機實測 | 額度對照 |
| --- | --- | --- |
| SQLite `rowsWritten` | **`252` 行**（`135` 次 `sqliteWrites` ＋ `117` 次 `alarmWrites`） | 每日 100,000 行的 `0.252%`，P0B 5,000 行門檻的 `5.04%` |
| DO 計費請求 | **`2,899` 次** | 每日 100,000 次的 `2.899%` |
| 寫入路徑 | WebSocket 收批期間 0 次 SQLite 寫入，0 個次級索引 | 核對檢查點及 alarm 計數 |
| Alarm 耗時 | 中位 `0.869 ms`，最長 `32.994 ms` | 封盤 `6.9–8.1 ms` |

本機結果只反映架構預算餘量。正式 **Go** 仍須完成獨立 Cloudflare Free 測試帳戶遠端部署、700 條 WebSocket 實跑及 Dashboard 核數。

每日 **08:00 HKT（00:00 UTC）** 重設。記錄測前、測後及重設後的 Dashboard，用量按整個帳戶合計。綵排、重賽及晚宴共用當日額度，跨重設的數字分兩日核算。[Workers 計費](https://developers.cloudflare.com/workers/platform/pricing/) · [DO 計費](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [單一 DO 限制](https://developers.cloudflare.com/durable-objects/platform/limits/)

| 項目 | 驗收方法 |
| --- | --- |
| Worker | [靜態命中](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/)不執行 Worker。計動態 HTTP 及每次升級，查 CPU 有否超過 10 ms、限流及錯誤。 |
| DO | 計到達房間的 HTTP／升級、alarm 及傳入訊息 ÷ 20 向上取整。儀表板原始訊息量未折算。查 ACK 的 p95／最慢值、尖峰及過載。 |
| SQLite | `telemetry.sqliteWrites` 取自 SQL 寫入計數，另加 `alarmWrites`。查實際讀取低於每日 500 萬行、總儲存低於 5 GB。 |
| 休眠 | 封盤後不再排 alarm，閒置時查用量有否停止增長。執行時間低於每日 13,000 GB-s。 |

**Go**　確認 `RECOVERY_SCORE_SWING_UNSAFE` 測例中止且不能發布，安全離線測例可正常發布。保存報告及儀表板差額。三種模式及重賽均有 700 條同時連線，六批、分母、名次、合作解鎖與獨立核算完全相符。零人隊被擋，接管 `4009`、撤銷 `4003`、補交、亂序、衝突、截頂、33 秒截止及重啟測試全部通過。合計一場三回合的 Worker 請求、DO 計費請求、SQLite 寫入各少於 5,000（每日 100,000 的 5%），寫入另以少於 1,500 行為目標。測試報告只屬估算，須確認全日有足夠餘量。

**No-Go**　有差異、無法核實封盤、延遲令有效批次錯過截止、超額或未完成遠端核對，立即中止。不要宣布臨時榜勝方，改用卡背 Menti 及獨立 100 Points 打氣。測試後停用測試密鑰，按清理期限刪除測試資料。
