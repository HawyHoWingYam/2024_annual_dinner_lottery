# 抽獎資料核對和復原

抽獎伺服器只可由一個程序寫入同一個 cache 目錄。每次操作先將結果、請求摘要和揭曉進度保存至 `server/cache/state.json`。成功後才更新記憶體、最近一次有效副本 `state.json.bak` 和稽核檔 `lottery_results.csv`。作廢及重設同樣會更新副本。如需保留舊活動，重設前先另行保存資料夾。檔案包含個人資料，限本地授權人員查閱。

## 兩個控制台同時操作

若控制台提示資料已更新，先在兩邊核對最新輪次、結果及下一輪獎項。重新打開作廢對話框或重新上傳 CSV 檢核，確認無誤後才再操作。重設對話框停留期間若另一邊已完成抽獎，即使按下第二次確認，伺服器亦會拒絕過期操作，保留新結果及其稽核。重設前請依[活動備份指引](event-backup.md)保存可復原的副本。

輪次由保存至揭曉退場完成期間，伺服器會拒絕任何把影片切到全屏的指令，包括由播放清單預設模式觸發的全屏播放。角落影片仍可播放或停止。中斷的輪次須先由操作員核對及重顯，待退場完成後才可切全屏。

若有人在服務以外直接修改抽獎 CSV，磁碟內容可能與控制台不同。此時開抽、選獎、作廢和重設都會暫停。請先核對活動備份及受影響檔案。修正單一檔案時可重新上傳該檔案，其他相關檔案仍須與控制台一致。已有抽獎紀錄時仍禁止改寫參加者或配額。

前端和後端需一同更新。自行接入 API 時請使用以下流程。

| 操作 | 需要傳送的資料 |
| --- | --- |
| 選獎及作廢 | 從 `GET /api/state?view=admin` 取得 `version`、`serverEpoch`、`nextRoundId`，分別以 `expectedVersion`、`expectedServerEpoch`、`expectedNextRoundId` 送出。作廢至少必須附上版本及 `recordId`，並以打開確認視窗當刻的資料為準。主投影選獎另傳 `stageId`。 |
| 重設全部紀錄 | `POST /api/admin/reset` 必須附上第一次確認前保存的三個欄位。切勿在確認後重新抓取版本代為重試。 |
| 套用 CSV | 先向 `POST /api/admin/csv/validate` 傳送 `kind` 和 `csvText`。檢核通過後，向 `POST /api/admin/csv/apply` 原樣送出兩者及回應的 `csvRevision`。此值會隨輸入內容、相關檔案、抽獎資料版本或服務重啟而改變。 |

過期或不完整的確認會收到 HTTP 409。伺服器仍會檢查檔案格式及開獎歷史限制，無效檔案可能收到 HTTP 400。切勿把測試請求指向正式環境。

可用 `node --test server/lotteryReliability.test.js` 在臨時資料夾驗證資料競態。完整雙控台綵排使用 `python e2e/rehearsal.py --suite concurrency --out artifacts/concurrency`，按現有綵排環境指定新建置的 `--dist`。此測試需要 Playwright 及本機瀏覽器，僅以臨時合成名單測試，包含成功作廢及重設。

## 當開抽要求未收到回應

1. 暫停開抽，核對控制台上的輪次及結果。使用原有開抽識別碼、輪次、資料版本及內容重試。已成功的要求只會取回原結果。
2. 已保存但稽核待修復時，關閉佔用 CSV 的試算表程式，再按控制台重建稽核。此動作按主檔重新產生全部稽核紀錄。
3. 主投影中斷時先確認幕上進度。重啟後未完成輪次顯示為中斷。需要再次展示才由操作員選擇重顯。這項操作沿用原輪次及得獎者。

## 主檔損壞或遺失

先停止抽獎服務，完整複製本機 cache 和 data 目錄到受管制位置，保留原始資料。切勿把兩個目錄清空後重開。

### 先核對本機副本

在專案根目錄執行 `node server/scripts/recover-lottery.js`，每次選用以下一種方式。

- `--help` 顯示用法。
- `--status [--data <dir>] [--cache <dir>]` 查核本機資料。
- `--restore <backupHash> [--allow-stale-audit] [--data <dir>] [--cache <dir>]` 復原主檔。`--allow-stale-audit` 只可配合 `--restore`，與 `--status` 或 `--help` 同用會被拒絕。

`--data` 和 `--cache` 預設分別為 `server/data` 和 `server/cache`。如需指定其他本機目錄，查核、復原和覆查須沿用同一對路徑。工具拒絕空白、UNC 或 URL 路徑。

~~~powershell
node server/scripts/recover-lottery.js --status --data server/data --cache server/cache
if ($LASTEXITCODE -ne 0) { throw '查核失敗，請暫停復原' }
~~~

`--status` 只讀取資料，不會列出得獎者姓名。先確認主檔 `state.json` 遺失（`missing`）或損壞（`invalid`）、名單及設定有效（工具內部檢查 `data.ok`）、副本 `state.json.bak` 有效（`valid`）且符合當次資料，並且 `cacheLocked=false`。逐項核對控台紀錄、最近輪次 `backupRound`、版本 `backupVersion`、筆數 `backupRecords` 和副本摘要 `backupHash`。

### 復原及覆查

**一般復原只在 `canRestore=true` 且人手核對無誤後才執行。** 除上述條件外，還須 `auditMatchesBackup=true`。現有 `lottery_results.csv` 須與按副本產生的 CSV 逐位元組相同。只有副本紀錄為零筆時，稽核檔遺失也算相符。一般復原只寫回主檔。

輸入剛才核對的 `backupHash`，須為 64 個小寫十六進位字元（`0–9`、`a–f`）。

~~~powershell
$backupHash = Read-Host '請貼上已核對的 backupHash'
node server/scripts/recover-lottery.js --restore $backupHash --data server/data --cache server/cache
if ($LASTEXITCODE -ne 0) { throw '復原失敗，請保留原檔' }
node server/scripts/recover-lottery.js --status --data server/data --cache server/cache
if ($LASTEXITCODE -ne 0) { throw '覆查失敗，請勿重開服務' }
~~~

### 稽核檔遺失或落後時（`--allow-stale-audit`）

先執行 `node server/scripts/recover-lottery.js --help`，確認工具已列出此選項。若最後一次開抽或作廢時試算表或防毒軟件佔用 CSV，稽核檔可能遺失或落後。只有在上述主檔、副本、資料及鎖的條件均符合，單因 `auditMatchesBackup=false` 而令 `canRestore=false` 時，才考慮此方式。**先停機並完整備份 `cache` 和 `data`，人手逐筆核實應以 `state.json.bak` 為準，才可繼續。**

工具取得 cache 鎖後會檢查稽核紀錄是否只向前更新（R03，`isAuditConsistentWithBackup`）。稽核檔可遺失。如檔案存在，須同時符合以下條件。

- CSV 可按 UTF-8 正確解析，標題列與副本產生的 CSV 完全相同，資料列數不超過副本紀錄筆數。
- 從第一筆起依次逐欄比對，每列均須與副本同一位置的紀錄相同。唯一例外是 CSV 仍為 `VALID`（`voided_at` 為空），副本已為 `VOIDED`（`voided_at` 非空），其餘欄位完全相同。

如有多餘資料列、UTF-8 或 CSV 損壞、標題不符、得獎者或獎項等欄位被改動，或由 `VOIDED` 回退至 `VALID`，工具會在寫入主檔及稽核檔前以 `AUDIT_CONFLICT` 停止，回傳 `1`。

~~~powershell
$backupHash = Read-Host '請貼上已核對的 backupHash'
node server/scripts/recover-lottery.js --restore $backupHash --allow-stale-audit --data server/data --cache server/cache
if ($LASTEXITCODE -ne 0) { throw '復原或重建稽核失敗，請保留原檔' }
node server/scripts/recover-lottery.js --status --data server/data --cache server/cache
if ($LASTEXITCODE -ne 0) { throw '覆查失敗，請勿重開服務' }
~~~

檢查通過後，工具先從 `state.json.bak` 復原 `state.json`，再按同一副本重建 `lottery_results.csv`。兩個檔案分別以原子方式寫入。如第二步失敗，主檔可能已復原，請保持停機並核對兩檔。

### 覆查結果及錯誤處理

兩種方式均須用 `--status` 覆查。確認 `primary: "valid"`、`audit: "matched"`，才啟動單一抽獎服務並核對控台紀錄。一般復原時若副本為零筆且原本沒有稽核檔，稽核檔仍會缺失，請先交由負責人核對。

查核成功即回傳 `0`，即使 `canRestore=false` 也一樣。復原成功回傳 `0`。參數或復原出錯回傳 `1`，包括摘要格式錯誤（`INVALID_HASH`）、無法取得鎖（`CACHE_LOCKED`）、主檔變更（`PRIMARY_CHANGED`）及稽核紀錄衝突（`AUDIT_CONFLICT`）。工具亦會拒絕符號連結（`UNSAFE_LINK`）、非一般檔案或有多個硬連結的檔案（`NOT_A_REGULAR_FILE`），以及應為目錄卻不是目錄的路徑（`EXPECTED_DIRECTORY`）。

復原工具與[啟動器](start-show.md) `startShow.cjs` 共用每個 cache 目錄的 Windows 具名管道鎖 `\\.\pipe\onigiri-<32-hex-id>`，同一時間只容許一方取得鎖。取得鎖後會重新核對副本摘要、名單及稽核內容，寫入前再確認主檔未變。副本、稽核內容或主檔有變便停止。只有原來存在的壞檔才會另存為 `state.damaged-*.json`，主檔遺失時沒有壞檔副本。

如有疑問，請保留原始檔案，暫停抽獎並交由負責人逐筆核對。名單與配額曾在外部變更時，先核對並復原當時使用的設定檔。

### 另行核對 USB

如有啟用 USB，`state.json` 會非同步複製，可能落後。先查看同步延誤及錯誤。若 USB 版本較新、有額外得獎紀錄、名單衝突或紀錄 ID 分歧，鏡像保護會拒絕覆寫。保留 USB 原檔供逐筆核對，切勿把 `--cache` 指向 USB 目錄。

上述步驟只用本機 `state.json.bak` 復原。[整場備份](event-backup.md)工具 `eventBackup.cjs` 的 `mirror` 只比較本機 `.bak` 和主檔，不能據此確認 USB 已同步。
