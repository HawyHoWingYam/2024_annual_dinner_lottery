# 演出電腦比較

本輪以現有 Intel 電腦作基線。先排除軟件故障、量度造成的干擾和錯誤音路。若在相同負載確認屬性能限制，直接安排更換演出電腦，保留畫質、追蹤、音訊緩衝及驗收條件。比較報告離線運作，未接攝影機、咪高峰或喇叭。所有模式保留原有門檻，演出時有警告一律等操作員判斷。

`e2e/programme.py` 可選 `--gpu default|software|d3d11` 和 `--inference cpu|auto`。把兩項放入 `$programmeArgs`。`compare_inputs.py` 只接收共用的 `$inputs`。

兩機要用相同的繪圖和推理設定。另記錄每次實際使用的繪圖後端和推理執行器（provider），保留報告。選了 `auto` 仍要核對實際執行器，確認兩次的工作由哪個裝置處理，才判斷差異是否來自顯示卡。

## 先確認兩次可以比較

在本機記錄兩台電腦各自的型號、供電、顯示器及投影解像度和刷新率、音訊路由、瀏覽器版本和硬件加速狀態。使用同一份抽獎及 Studio 程式、前端建置、人像和示範音庫。維持相同的主投影、靜音預覽、兩個控制台與視窗位置。另一台電腦也要預先備妥[測試所需檔案](e2e-matrix.md)。不要在試驗時同時轉碼、編譯或產生新聲音。

兩台電腦先各跑一次相同的選項。只需初篩可用下面的指令。正式比較請跳至下一節，預留超過兩小時。下例假設前端已建置在 `artifacts/e2e-static/`。每次重跑用未使用的輸出目錄。

```powershell
# 初篩包括動作、嘴形、主投影、雙台、三種追蹤及五種角色模式的長測
python -B -X utf8 e2e/programme.py --case motion_path lipsync console_load tracked_soak soak --dist artifacts/e2e-static --out artifacts/screen-01
```

## 完整比較先核對輸入，再開始量度

完整比較包括抽獎、交接、短片、救場、核音、預覽及至少 30 分鐘的連續主持。先在原機執行下列程式，輸入 `base`。原機寫出摘要後，只需把 `inputs-01.json` 複製到候選機的 `artifacts/`。候選機執行相同程式，輸入 `compare`。兩台都從抽獎專案根目錄開始。核對與量度共用 `$inputs`，各機可按安裝位置修改路徑，必須使用同一批示範頁及姿勢片。

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $role = Read-Host '原機填 base，候選機填 compare'
    if ($role -notin @('base', 'compare')) { throw '請確認目前電腦的角色' }
    $run = 'artifacts/machine-01'
    $reference = 'artifacts/inputs-01.json'
    $programmeArgs = @(
        '--gpu', 'default',
        '--inference', 'cpu'
    )
    $inputs = @(
        '--dist', 'artifacts/e2e-static',
        '--studio', (Resolve-Path -LiteralPath '../langcore-live2d-studio').Path,
        '--voice-preview', 'artifacts/onigiri-voice-v2.html',
        '--pose-clips', 'artifacts/pose-capture-admin-01/clips'
    )
    python -B -X utf8 e2e/programme.py --local-show @inputs @programmeArgs --out $run --check-only
    if ($LASTEXITCODE -ne 0) { throw '請先補齊預檢列出的項目' }
    if ($role -eq 'base') {
        python -B -X utf8 e2e/compare_inputs.py @inputs --out $reference
    } else {
        python -B -X utf8 e2e/compare_inputs.py @inputs --against $reference
    }
    if ($LASTEXITCODE -ne 0) { throw '請先核對差異，再比較效能' }
    python -B -X utf8 e2e/programme.py --local-show @inputs @programmeArgs --out $run
}
```

`--check-only` 列出缺項及受影響的測試，不會開啟瀏覽器或建立結果目錄。`ready` 只代表目前沒有已知缺項。核對程式會讀取模型和音檔，完成後才進入長測。執行環境、硬件加速和場地音路仍須另行核實。

兩個工具預設 `--voice-preview artifacts/onigiri-voice.html`。範例明確指定 v2。若改用 `--room-page`、`--whole-page` 或 `--standing-sha`，兩台均加到 `$inputs`。

`compare_inputs.py` 結束碼 0 表示已成功寫檔或所列輸入一致，1 會以 `changed` 列出有差異的分類，2 的 `invalid` 指出缺項、校驗不符或摘要格式不合。摘要只含版本、固定分類、項目數及 SHA-256。除核心程式、前端、Studio 投影與角色、模型、人像和三套示範音庫外，工具會核對預覽頁、姿勢片。`templates` 涵蓋綵排室、姿勢評審頁的 Python 程式和 HTML 模板。舊摘要缺少這一組時，請在兩台使用同版工具重新建立基線。工具不會追讀網頁連結、正式場次、評審席位或電腦設定。

## 匯出匿名量度

待 `programme.json` 寫完才匯出。即使有項目失敗、受阻或需覆核，也應保留該輪全部結果。只做初篩時，將 `--run` 改為 `artifacts/screen-01`。匯出只需 Python 標準庫。

```powershell
python -B -X utf8 e2e/machine_report.py --run artifacts/machine-01 --out artifacts/report-01
```

跨機核對只交換原機的輸入摘要及對應的 `machine-metrics.json`。請記下哪一份摘要對應哪一輪量度。`plan.json` 內有完整命令與本機路徑，請和原始測試資料一併留在原機。舊測試無法事後證明當時使用的輸入。

## 看出差別

1. 開啟候選電腦的 `artifacts/report-01/index.html`。按「加入比較電腦」選取原機產生的 `machine-metrics.json`。上行是候選機，下行是參照機。頁面只在記憶體讀取參照，按「移除參照」可回到單機。
2. 核對投影及角色幀率。每種模式至少五分鐘，目標 60 fps。平均低於 59.5 fps、P95 大於 20 ms 或最長一幀超過 100 ms 均須覆核。另查[負載量度範圍](soak-test.md)。
3. 固定人像另行檢查面、上半身和全身。全身要同時見到面、軀幹、兩手和兩腳。所有指定部位同時有效的抽樣比例至少 95%，有效回報間距最長 1 秒。若幀率好但追蹤差，交叉檢查同圖同版的三種取景以及[模擬關節動作](detector-fixtures.md)。不要只憑一張相的結果判斷電腦性能。
4. 比較讀名嘴形和播放時間，驗證急停及三條應急路徑。實體延遲用[會場雙軌量度](pa-latency.md)另行核對。
5. 「需處理」依主報告列出失敗、受阻和覆核。未測及無數值的「—」不可當作零次異常。若只有軟件測試或焦點模擬失敗，先按該項記錄辨別原因。若同等條件下候選機消除了原機的聲音中斷或停格，再安排實體綵排確認。

比較頁只載入 `machine-metrics.json`，內含版本、固定欄位及代號、狀態和數值。影像、名單、命令、絕對路徑、裝置名稱及日誌均留在原機。本版量度格式為 `schema 2`。不同版本、額外欄位或大於 64 KiB 的參照檔會被拒絕。若保留了舊版本的原始測試目錄，可用現版命令重新匯出匿名數值。

## 保留兩次測試

也可用命令列固定參照資料，將 `--against` 指向另一份匿名 JSON 或已完成的測試目錄。兩個目錄均不會被修改。下例同樣適合比較同一台電腦的兩輪結果，請另記哪一輪有改動。頁面內含兩次數據，旁邊新匯出的 JSON 只包括 `--run` 的測試。

```powershell
python -B -X utf8 e2e/machine_report.py --run artifacts/machine-02 --against artifacts/report-01/machine-metrics.json --out artifacts/compare-02
```

工具會按現有規則重讀舊報告。舊測試欠資料可列作未測或待覆核，原先的失敗不會改寫成通過。個別項目的複測記錄獨立保留，不能用較短的測試取代原長測。
