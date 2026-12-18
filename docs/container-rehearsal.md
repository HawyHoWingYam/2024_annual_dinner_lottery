# 容器隔離綵排

**容器尚未完成實跑，不列作年會備援。** 已在 Windows 的 Node 26 生成獨立前端及虛構資料，驗證 Compose 設定，並在隔離的本機測試伺服器核對舞台、控台、兩個 JS 檔及抽獎資料健康狀態。當時 Docker Linux 引擎無法連線。容器建置、重啟保存、無外網冷啟及 Studio 串接仍待實測。

請另行按現場 Windows 啟動方式完成綵排。以下步驟只供技術人員在隔離環境測試抽獎服務。請勿掛載正式名單、音庫、影片、`server/data`、`server/cache` 或實際演出資料夾。

## 結構

- 前端建置與後端均需 Node.js 22 或以上。`.dockerignore` 預設排除所有檔案，只放行 `Dockerfile`、必要的後端模組及腳本、共用的 `lotteryEngine.cjs`、`package.json`、`package-lock.json` 和 `SFX_CATALOG` 指定的四個音效檔（`roof_open.wav`、`rain_swoosh.wav`、`winner_reveal.wav`、`award_chime.wav`）。測試、`server/data/`、`server/cache/` 及其他錄音均不送入建置環境。
- `Dockerfile` 使用 Node 22，建置時先以 `USER node` 切換至非 root 使用者，再載入 `server.js` 和 `scripts/container-health.js`，逐一驗證四個音效檔並檢查讀取權限。
- `docker-compose.yml` 設定 `init: true`、`read_only: true` 及 `security_opt: [no-new-privileges:true]`。容器根檔案系統唯讀，三個主機目錄掛載均設定 `create_host_path: false`，須事先備妥目錄。
- 主機生成的 `dist` 唯讀掛載至 `/app/product/dist`。這個目錄包含舞台、控制台、JS、圖片和店員動畫。請使用同一次檢出的程式和前端，避免跨版本混用。
- 測試名單在獨立的 `data`，抽獎主檔、備份及稽核在獨立的 `cache`。兩者從主機讀寫掛載，需容器內的 `node` 使用者有權存取。重建容器時必須使用同一個測試資料夾才能復原同一場綵排。
- 服務只發布至主機的回環位址（`127.0.0.1:${LOTTERY_REHEARSAL_PORT:-18888}:18888`）。以下改用主機埠 19888，避開正式服務。
- `server/scripts/container-health.js` 先確認 `data` 和 `cache` 均為可讀寫目錄。所有 HTTP 請求只限回環位址，不接受重新導向，共用預設 4000 毫秒、上限 4500 毫秒的時限，低於 `HEALTHCHECK` 的 5 秒。舞台和控制台的 HTML 須引用對應的 JS，兩頁及兩個 JS 的 HEAD 檢查均須回傳 HTTP 200 和正確的內容類型。`/api/state?view=stage` 須回傳 HTTP 200、`application/json` 及符合 `healthOk === true` 的 JSON 物件。健康狀態不代表音響、投影或 Studio 已通過驗收。
- Compose 預設設定 `MC_NO_STUDIO=1` 和 `MC_NO_VOICE=1`，以無角色、無即時語音的純舞台開始綵排。容器不包含相鄰 Studio 或 Agent 外掛。容器內的 127.0.0.1 與瀏覽器所在主機的 127.0.0.1 不同。單獨掛載 Studio 靜態檔無法提供開發伺服器的 Agent 服務。

## 在 PowerShell 準備

先在可連網的隔離工作副本安裝前端依賴。使用新的臨時資料夾，避免覆蓋現用前端。以下命令不會開啟鏡頭或咪高峰。

```powershell
npm --prefix product ci
$env:LOTTERY_REHEARSAL_DIR = node scripts/prepare-container-rehearsal.js
if ($LASTEXITCODE -ne 0) { throw "綵排目錄未完成" }
$env:LOTTERY_REHEARSAL_PORT = "19888"
docker compose -p onigiri-rehearsal config --quiet
docker compose -p onigiri-rehearsal build
docker compose -p onigiri-rehearsal up -d --no-build --wait
```

請記下 `$env:LOTTERY_REHEARSAL_DIR`，測試完成前保留該目錄。重新執行準備腳本會建立另一場全新綵排。

## 待驗收項目

1. 在主機瀏覽器開啟 [舞台](http://127.0.0.1:19888/) 和 [控制台](http://127.0.0.1:19888/admin.html)。確認有 16 名虛構參加者、11 個名額。只有主投影可回報揭曉。
2. 開抽十人並完成揭曉。記錄輪次、進度、有效記錄數，核對測試 `cache` 下的 `state.json`、`state.json.bak` 和 `lottery_results.csv`。確定不含正式活動資料。
3. 保持同一個 PowerShell 工作階段，執行以下命令。第二條命令前斷開外網，確認不需要重新安裝或拉取映像。

```powershell
docker compose -p onigiri-rehearsal down
docker compose -p onigiri-rehearsal up -d --no-build --pull never --wait
```

4. 確認十名結果及原輪次仍在，沒有重抽或自動補播。再測揭曉途中中斷，確認操作員可手動重顯。需要核對資料時，依[抽獎資料復原說明](lottery-recovery.md)理解條件。復原命令預設對應本機專案的正式目錄，**切勿用它處理這個臨時目錄**。
5. 如需測試外部 Studio，請獨立啟動 Studio，在 Compose 覆寫檔將 `lottery` 服務的環境變數改為 `MC_NO_STUDIO=0`，設定容器可連線的 Studio 端點並重建容器。另行確認主機瀏覽器可達的端點，再測試主投影、首幀、讀名、急停、斷線和手動復原。未通過前不使用容器作演出備援。
6. 完成後執行 `docker compose -p onigiri-rehearsal down`。核對並保存綵排證據，原機的活動資料和已確認抽獎結果應保持不變。
