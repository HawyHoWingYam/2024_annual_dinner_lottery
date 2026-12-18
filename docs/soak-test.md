# 六種飯糰主持模式的長時間綵排

這套綵排用同一台電腦依次跑六種模式，每種預設量度 300 秒，連同啟動、切換及收尾需時超過半小時。每次用臨時資料夾的合成得獎名單、測試音、模擬鏡頭及模擬咪高峰。瀏覽器靜音，投影、兩個後台和一個只讀預覽同時開啟。Studio、抽獎服務及 CPU 變聲器只用本機連線。

預設讓投影使用 CPU 推理。臉、身體及手各有獨立工作執行緒，每個偵測器只收一張未完成的影格。鏡頭輸入、各部位處理率及最近有效資料年齡分開記錄。合成圖案有人像缺失警告屬預期，不能以分析率推斷偵測成功。

Windows 的虛擬環境啟動器及其變聲子程序一起納入 `vcCpu`。`reserveMs` 是預留播音時間，`maxGapMs` 是實際缺樣最長時間，`queueDrops` 是佇列已滿而丟掉的段數。`glitches` 記錄空隙與溢出的合計次數。舊測試紀錄沒有新欄位時保留空值。

## 重現

在抽獎專案根目錄開啟 PowerShell。先備妥三個專案的依賴、相鄰 Studio 及本機 LLVC。[rehearsal.py](../e2e/rehearsal.py) 可在獨立 Python 3.12 環境 `artifacts\e2e-pw` 用 Playwright 配 Windows 本機 Edge 或已安裝的 Chromium。變聲器預設用 `artifacts\mc-onnx\Scripts\python.exe`（Python 3.12、ONNX Runtime，按 GPU 或 CPU 鎖定 `requirements-voice-gpu.txt` 或 `requirements-voice.txt`，不裝 PyTorch）。

`e2e/rehearsal.py` 預設 `--inference cpu`，投影追蹤偵測用 CPU。改用 `--inference auto` 則沿用 Studio 優先使用 WebGL 的設定。

RTX 5060 Ti（Blackwell `sm_120`）離線 TTS 及對齊另用 `artifacts\voice-gpu-py312`（PyTorch `cu128`）。長測或開場前跑 `.\start-show.ps1 -Offline -Inference auto -CheckOnly` 預熱 PTX JIT 快取（GPU 冷啟動探針上限 90 秒）。啟動器的 `-Inference auto`、`-Inference cpu` 及 `-VoiceEngine` 配搭見[Windows 本機演出啟動](start-show.md)。

```powershell
# 選用，安裝在這個專案的綵排輸出目錄
python -m pip install --target artifacts/e2e-deps --only-binary=:all: --no-deps psutil==7.2.2

# 每次改前端後，將正式建置輸出至獨立目錄
$dist = Join-Path (Get-Location) "artifacts/e2e-static"
npm.cmd --prefix product run build -- --output-path $dist

# 先驗證報表計算，不開啟瀏覽器
python -B e2e/soak_metrics_test.py

# 每次選新目錄，避免覆蓋上一輪的結果
$run = Get-Date -Format "yyyyMMdd-HHmmss"
python -B e2e/rehearsal.py --suite soak --normal --seconds 300 --out "artifacts/soak-$run"
```

`--normal` 使用正常動效。省略時會要求瀏覽器減少動態效果。可用 `--seconds 9` 先核對連線及儀表。短測無法代替完整綵排。60 秒起會額外核對兩頁均有顯示，並要求自動模式至少讀完一頁十個名字。每個模式的量度從兩個逐幀計時器就緒後開始，切換耗時另記在 `switch`。收尾會等當前一句結束，再由測試程式明確離開頒獎頁和交回控制。

| 模式 | 畫面及聲音 | 操作 |
| --- | --- | --- |
| `face`、`upper`、`full` | 合成鏡頭分別開啟面部、上身及全身推理，持續用合成咪經本機 LLVC 發聲 | 顯示十人名單，定時轉到兩人頁再返回，切換開心及平靜表情 |
| `live` | 關閉鏡頭，保留即時變聲及自動角色動作 | 同樣操作名單及表情 |
| `manual` | 不開鏡頭或咪，按次觸發倒數預製音及角色動作 | 約每六秒播一次，在兩段之間翻頁 |
| `auto` | 按真實播音確認逐個高亮及讀名，播出合成測試音 | 十人頁讀完才轉兩人頁，讀完再返回，循環至計時結束 |

## 先核對量度干擾

同步 Playwright 需要持續處理隔離場次的本機請求。Windows 的系統效能計數器有機會等候數秒。測量時改用獨立執行緒讀取計數器，主執行緒在等候期間繼續處理請求，保留原有的 5.2 秒輸出租約。每行的 `load.counterReadMs` 記錄等候時間。若遺失角色畫面，會保留主投影可讀到的最後樣本，再嘗試關閉當前音路。量度中斷仍會判定失敗。用[心跳對照](e2e-matrix.md#心跳快捷鍵及第二個後台)核對這條路徑。

### Windows 單機遮擋測試

另開閒置的 `-Rehearsal` 場次（`http://127.0.0.1:18888`），確認可抽、角色已開、未上鎖且無主投影、影片或直播。[遮擋腳本](../interaction/scripts/single-pc-occlusion-drill.mjs)用 Node 22+ 經 CDP 直接控制有畫面的本機 Chrome 或 Edge，毋須 Playwright，保留 Chromium 背景節流。腳本切換舞台鍵盤鎖，600 秒內每 60 秒輪換 B2／B3 全屏模擬窗遮住 B1，最後在鎖定期間試 `Shift+X`。

先用 `--dry-run --json` 預檢，確認 `--url` 指向本機回送位址、參數在容許範圍內、找得到本機 Chrome 或 Edge（`browserFound`、`browserKind`），以及 `--out` 目標並非目錄或符號連結。預檢不會發出網絡請求、啟動瀏覽器或寫入檔案（`mutationsPerformed: false`、`outWritten: false`）。腳本只輸出經過濾、不含個人資料的 JSON 報告。

逐行執行以下指令。預檢的 `exitCode` 為 `0`（通過）才執行第二行的 600 秒遮擋測試。`1` 表示設定錯誤，正式測試另以 `2` 表示驗證失敗。

```powershell
npm.cmd --prefix interaction run drill:occlusion -- --dry-run --json --out "$env:TEMP\occlusion.json"
npm.cmd --prefix interaction run drill:occlusion -- --duration-sec 600 --switch-interval-sec 60 --out "$env:TEMP\occlusion.json"
```

核對 `leaseDrops=0`（`stageChannel` 租約 5.2 秒）、`renderStalled=0`、`panic=true`（JSON 內為 `panicVerified`）及零誤抽。按[互動操作卡](../interaction/docs/operator-interaction-runbook.md)再用真實視窗覆驗。

## 判讀結果

先看輸出目錄的 `soak.json`。每種模式完成後即更新。`summary.json` 也會保留 `metrics.soak`。每個 `soak-模式.jsonl` 約每兩秒寫入一筆，保留到當時收集的所有逐幀間隔、角色和聲音遙測、負荷、操作時間和錯誤，便於對照翻頁前後的停格。另有 `browser.log` 及各頁事件記錄。

- **failed** 表示功能出錯，例如非預期切換、主投影失聯、畫面被隱藏、相機斷線、兩條聲路重疊或播放確認不齊。程式記錄錯誤，嘗試完成其他模式，最後以失敗結束。
- **review** 表示有指標低於目標、負荷缺測或有舞台警告。這些情況會保留量度結果，可能仍有 `summary.success=true`。請逐項查看 `review` 及 `errors`。
- **ok** 表示本次量度未觸發以上條件。仍須另做現場實機和真人驗收。

| 報表欄位 | 讀法 |
| --- | --- |
| `stage`、`rig` | 投影及 Studio iframe 各自以 requestAnimationFrame 記錄幀間隔。P50 為中位數，P95 和 P99 用向上取整的排名，另列最長一幀、超過 33.4、50、100 毫秒的次數及首尾等待。fps 為總間隔數除以總秒數。目標穩定 60 fps，平均低於 59.5、P95 超過 20 毫秒或停格超過 100 毫秒會標記覆核。 |
| `studioReports`、`health` | 角色真正繪製時的定期回報和主投影心跳。drawP95Ms 包括角色計算及提交 WebGL 的時間。伺服器的 fps 採樣和逐幀原始數據分開列示。 |
| `camera` | 畫面、臉、身體、左右手和左右腳最後有效樣本距今毫秒數，另記錄超過 250 毫秒、缺樣及略過影格、臉部、姿勢和手部推理頻率。畫面逾期或中位低於 24 fps 會提示覆核。合成鏡頭可能只有測試圖案。未認到人時會顯示 null 或 n=0，臉部推理頻率無法代表成功追蹤率。 |
| `audio` | 核對指令、開始及結束確認、限幅器連接及解除次數。maxInputs 應為 1。commandToSignalMs 從投影收到指令計至總增益後首次量得訊號，包括測試音本身開頭的靜音。clipEndDriftMs 為兩次播放確認的間隔減去解碼長度。 |
| `vcMs`、`glitches`、`playoutDelta` | 用當次變聲工作執行緒約每秒一次的回傳時間樣本和累積緩衝中斷計數，目標為零次中斷。預製音沒有 LLVC 數據。瀏覽器若提供播放補幀統計，會另列首尾差額。空物件表示該介面沒有數據。health.audioLatencyMs 為瀏覽器估計的輸出延遲。 |
| `load`、`first`、`last`、`delta` | CPU、RSS、GPU 僅取本次綵排程序樹。對比首尾各約 30 秒，短測各取半段。正數代表尾段增加。rssMiB 為常駐記憶體之和，可能重複計算共用頁。cpuPercent 已除以邏輯處理器數，vcCpu 等分組數值以單個邏輯處理器滿載為 100%。 |
| `load.hostAvailableMiB`、`load.hostTotalMiB` | 由 psutil 另取整部電腦的可用及實體記憶體。可用記憶體的 `min` 和 `atSeconds` 記錄最低值及距離測試起點的秒數。缺少取樣時省略。只記容量，不記其他應用程式的名稱。 |
| `load.gpuPeakEnginePercent` | Windows PDH 的 GPU Engine 計數器。先把本次不同程序對同一實體引擎的負荷相加，每次輪詢取最忙引擎，另列 3D、Copy 等類別。不同引擎可並行工作。若缺少 psutil、Windows 計數器或可歸屬此測試的樣本，請看 gpuErrors、gpuMissingSamples 及 loadError。缺測不當作零負荷。 |

每條開咪路徑另有 `stream`，核對同一 `sessionId` 的首尾、音訊處理執行緒最慢往返、首段逾時、缺樣和佇列丟失。純檔案不建變聲工作。詳見[交接測試](dress.md)。瀏覽器不支援播放補幀統計時標示 `unsupported`，不能用內部數字代替實體聲道量度。

這套測試能找出停格、音訊緩衝中斷、資源趨勢及意外接管。無法從合成影像評估真人面捕準確度，也無法從靜音瀏覽器判斷粵語自然度、現場喇叭延遲或投影機的實際顯示時間。
