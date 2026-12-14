# 場次備份與隔離還原

適用於 Node.js 22 或 24，須已安裝本專案鎖定的伺服器依賴。以下 PowerShell 指令從抽獎專案根目錄執行。範例中的磁碟和資料夾是示例，請按實際位置替換。

**先停抽獎服務和所有匯入、核音、剪片及同步程序。** 記錄場次、最後輪次、有效及作廢筆數、程式提交版本、音庫版本和操作時間。`--stopped` 是操作員確認，工具無法鎖住其他程序。只在可控本機磁碟操作，不要用同步資料夾、網絡磁碟、映射磁碟、專案目錄或網站可讀位置。

**換機時保留備份原件。** 用 `verify` 核對後，先 `restore` 至新目錄，再用該副本的 `data` 及 `cache` 啟動。直接以備份原件開場，切換主持設定、重建稽核或開抽都可能令備份失效。啟動器及備份工具會拒絕把帶有備份清單的目錄當作工作場次。

**綵排另行建立。** 在新電腦用 [`-Rehearsal`](start-show.md) 建立隔離場次。備份工具在篩選音庫或影片前會查驗 `synthetic.only` 和 `.synthetic-testing` 標記。新啟動器在第一次啟動或重開綵排時會在資料與結果目錄各加一個標記。`-CheckOnly` 不會補寫。遇到 `REHEARSAL_SOURCE` 時請重新選取正式場次，切勿刪除標記。舊版精簡備份或零散複製的 CSV 可能已失去全部標記，單靠校驗無法判斷來源，必須另對場次、輪次與筆數。

## 1. 確定範圍

| 資料 | 備份方式 |
| --- | --- |
| `server/data` | 必須有 `participants.csv`、`prizes.csv` 和 `pool_quotas.csv`。若有 `awards.csv` 也原樣保存，包括內部讀音和識別碼。 |
| `server/cache` | 保存存在的 `state.json`、`state.json.bak`、`lottery_results.csv`、`mc_settings.json` 及 `media_config.json`。主持設定只含已套用的模式、聲線、表演、站位和急停狀態。重啟後不會自行開咪、啟動鏡頭或接續播報。沒有主檔時，只有確認是全新場次且沒有舊副本或稽核才可加 `--initial`。 |
| `data/audio_cache` | 加 `--audio` 才複製整個目錄，包含已安裝音庫、版本指標、舊快取及子目錄。 |
| `data/videos` | 加 `--videos` 才複製整個目錄。影片會按塊讀取。請預留完整備份和還原副本的空間。 |

未選的目錄不會在還原時建立。選了但目錄不存在會中止。工具略過舊版 `users.csv`、`prize_items.csv`、壞檔留底、暫存檔和其他未列明的檔案。如需保留損壞現場，先按[抽獎資料核對和復原](lottery-recovery.md)另行完整保全原目錄。主檔損壞、與名單不符或遺失但仍有稽核或副本時，備份工具拒絕自動選擇結果。

外部音庫、製作用原錄音、變聲模型、Studio、角色原圖、程式及前端建置須另行保存。外部角色及 Edge 音庫分開按[音庫匯出與核對](voice-production.md)保存。角色重建另見[離線重製與還原](rig-rehearsal.md)。本工具只核對檔案和抽獎資料，不能證明影片能播放、語音正確或 Studio 已啟動。

## 2. 建立備份

先準備權限受限的本機父目錄，例如 `D:\PrivateShows`。每次使用新名稱。目的地必須不存在或完全空白。資料、快取與目的地不能互相包含。

```powershell
$tool = 'server/scripts/eventBackup.cjs'
$source = 'server/data'
$cache = 'server/cache'
$kit = Join-Path 'D:\PrivateShows' (Get-Date -Format 'yyyyMMdd-HHmmss')
node $tool status --data $source --cache $cache
if ($LASTEXITCODE -ne 0) { throw '停下並核對原始資料' }
node $tool create --stopped --data $source --cache $cache --out $kit --audio --videos
if ($LASTEXITCODE -ne 0) { throw '備份未完成，請保留原檔' }
```

不備份大檔時略去 `--audio`、`--videos`。若 `status` 回報 `initial: true`，先確認選對快取目錄而且尚未抽獎，再於 `create` 加 `--initial`。抽過獎的場次不可以此繞過遺失的主檔。

記下輸出中的 `snapshot`、`sha256`、`scope`、`node` 和 `event`。**完整的 64 位小寫 SHA-256 摘要應與備份分開保管。** 備份內容為原始檔、逐檔 SHA-256 的 `manifest.json` 和最後寫入的 `manifest.sha256`。清單亦會記錄檔案相對路徑，可能包含人名。檔案未加密，摘要沒有身分簽署功能。請採用加密磁碟及限權資料夾，嚴禁發佈、上傳 Git 或傳送到群組。

## 3. 校驗並還原至新位置

```powershell
$expected = Read-Host '輸入建立時另外保存的 SHA-256'
node $tool verify --from $kit --sha256 $expected
if ($LASTEXITCODE -ne 0) { throw '備份校驗失敗' }
$restored = Join-Path 'D:\PrivateShows' ('restore-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
node $tool restore --from $kit --sha256 $expected --out $restored
if ($LASTEXITCODE -ne 0) { throw '還原未完成，切勿啟動該副本' }
node $tool status --data "$restored\data" --cache "$restored\cache"
```

單獨 `verify` 不加 `--sha256` 僅能發現清單與實物不一致。還原必須給出另存摘要。只支援 `lottery-event-v1` 和現用程式能驗證的主檔格式。若 `sameDataCode` 為 `false`，代表抽獎引擎、資料讀寫程式或伺服器鎖檔版本不同。先找回原提交和依賴版本再測試，勿直接上台。不同 Node 版本本身不會改變檔案摘要。

核對 `event.version`、`roundId`、`attempt`、`status` 及 `records`。總筆數包含作廢。舊版主檔可能沒有輪次識別碼。還原成功後新目錄須有可讀的 `restore-complete.json`，其中摘要與另存值一致。若失敗，保留未完成副本，另建新空目錄重試。工具不會覆寫、清理或自動修補任何現有檔案。符號連結、Windows junction、硬連結和不兼容 Windows 的檔名會被拒絕。

寫入前會先預留空白的 `manifest.sha256` 或 `restore-complete.json`。檔案空白或不完整表示尚未完成核對，請保留現場並改用新的空目錄重試。

## 4. 隔離重啟及稽核

先用虛構資料執行 `node --test server/eventBackup.test.js`。測試會模擬主投影已開始揭曉但稽核被佔用，在新目錄啟動服務，取回原輪次及重建稽核。測試不會讀取正式名單。

需要人工驗證已還原的副本時，在同一個 PowerShell 設定還原路徑，使用專用本機埠。保留預設的正式啟動方式供現場使用。以下核對程序只啟動隔離服務，不啟動 Studio 或咪高峰。

```powershell
$env:RESTORED_EVENT = $restored
@'
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(process.env.RESTORED_EVENT);
const marker = JSON.parse(fs.readFileSync(path.join(root, "restore-complete.json")));
if (!marker.ok) throw Error("Incomplete restore");
const offline = () => ({ online: false, checkedAt: Date.now() });
const app = require("./server/server").createApp({
  dataDir: path.join(root, "data"), cacheDir: path.join(root, "cache"),
  staticDir: path.resolve("product/dist"), watchFiles: false,
  avatarBridge: { getCachedStatus: offline, checkStatus: async () => offline(), studioUrl: "http://127.0.0.1:5173" }
});
const server = app.listen(0, "127.0.0.1", () => console.log(server.address().port));
'@ | node
```

在另一個 PowerShell 輸入上一步印出的臨時埠。只列核對欄位，避免在終端顯示完整名單。

```powershell
$port = [int](Read-Host '輸入隔離服務顯示的臨時埠')
$api = "http://127.0.0.1:$port/api"
$view = Invoke-RestMethod "$api/state?view=admin"
$view | Select-Object version,auditPending,backupAvailable,storageError
$view.round | Select-Object roundId,attempt,status
$view.records.Count
```

若停機時仍在揭曉，重新啟動的狀態應是同一 `roundId` 與 `attempt`，狀態顯示 `interrupted`，不會自動重播。已完成的輪次應維持 `completed`。不要用開抽來測試還原。若 `storageError` 有內容、筆數或輪次不符，停止服務並保留全部原件交由負責人核對。

若確認主檔和得獎紀錄正確而 `auditPending` 為真，先保留原稽核，關閉佔用試算表程式，只在已核對的隔離埠重建稽核。以下操作會更新還原副本的稽核檔。原備份和主檔保持不變。

```powershell
$repair = Invoke-RestMethod -Method Post "$api/admin/audit/repair" -ContentType 'application/json' -Body '{}'
$repair.state | Select-Object auditPending,storageError
```

第一個視窗按 Ctrl+C 停止隔離服務，重跑 `status`。確認稽核為 `matched`。若 `mirror` 不是 `matched`，另行核對主檔和副本版本，不可自動選用舊副本。尚未抽獎的空場次可以沒有副本或稽核。確認影音檔、角色和 Edge 備援版本、影片連結、實機輸出及人工交接後，才由負責人決定是否採用該副本。切勿把預設指向正式目錄的 `recover-lottery.js --restore` 用於隔離演練。

## 5. 用同一份還原副本做開場預檢

在新電腦的抽獎專案根目錄使用上文的 `$restored` 和 `$expected`。保留整個還原目錄結構。兩次還原即使來自同一備份，也要分開使用。請先停止上一節的隔離服務。

```powershell
$receipt = Get-Content -LiteralPath (Join-Path $restored 'restore-complete.json') -Raw | ConvertFrom-Json
if (!$receipt.ok -or $receipt.sha256 -cne $expected -or !$receipt.sameDataCode) {
    throw '請核對還原狀態、摘要及程式版本'
}
$show = @{
    DataDir = Join-Path $restored 'data'
    CacheDir = Join-Path $restored 'cache'
}
.\start-show.ps1 @show -Offline -CheckOnly
if ($LASTEXITCODE -ne 0) { throw '預檢失敗，請先核對資料及演出服務' }
```

確認現場採用這份副本後，才在同一視窗執行 `.\start-show.ps1 @show -Offline`。不要漏掉 `@show`。核對後台目前的輪次、得獎筆數及應急聲畫。日後再做備份，請用這一對目錄作來源並指定新的備份目的地。

| 錯誤 | 處理 |
| --- | --- |
| `BACKUP_SOURCE` | 選到備份原件，請先還原至新目錄。 |
| `RESTORE_PAIR_REQUIRED` | 兩個路徑未指向同一次還原的 `data` 和 `cache`，請核對路徑。 |
| `INCOMPLETE_RESTORE` | 還原完成標記無效、結果目錄遺失，或曾有抽獎主檔而現已遺失。保留原件和所有副本，核對最近一次實際抽獎紀錄後才決定如何復原。 |
