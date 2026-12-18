# 本機離線綵排測試清單

[programme.py](../e2e/programme.py) 把既有測試逐項串行執行。每次另開瀏覽器工作階段，使用臨時虛構名單和合成聲音。鏡頭輸入按項目使用測試圖案或已備妥的本機圖檔。測試音量已靜音。抽獎與 Studio只在本機迴路連線。入口不會下載、重建前端、安裝模型、改動正式場次或覆寫舊報告。

## 日常重跑

在專案根目錄執行。預覽只需 Python 標準庫，不檢查素材，也不建立目錄。

```powershell
# 預覽六個快速項目
python -B -X utf8 e2e/programme.py --dry-run

# 執行快速測試
python -B -X utf8 e2e/programme.py

# 只驗兩個離線核音頁，不用前端、Studio 或模型
python -B -X utf8 e2e/programme.py --case listening_test review_browser

# 按指定次序測試，重複名稱只跑一次
python -B -X utf8 e2e/programme.py --case stage video --case concurrency

# 先預覽全部 24 項，確認可預留超過一小時才實跑
python -B -X utf8 e2e/programme.py --full --dry-run
python -B -X utf8 e2e/programme.py --full
```

`--case`、`--full`（24 項）、`--extended`（30 項）和 `--local-show`（36 項）只選一項。省略時維持六項快速測試。上述每次真正執行都會建立 `artifacts/e2e-<UTC時間>-<隨機編號>/`，開始及結束時會列出位置。可用 `--out artifacts/新目錄名稱` 指定另一個尚未存在的目錄。

## 開跑前準備

換機前先用 `--check-only` 檢查同一組參數。`--dry-run` 只列出命令。兩者互斥，均不開啟瀏覽器或產生結果目錄。檢查通過回傳 0，缺項回傳 1，參數或路徑錯誤回傳 2。檢查結果的 `missing` 列出各項問題及受影響的案例，`blocked` 列出有缺項的全部案例。通過預檢後，實際執行仍會在各項開始時重新檢查。請保留完整的 [36 項比較](machine-report.md)。

- 實跑沿用 [CI 所列環境](ci.md) 的 Node.js、Python 3.12 及 `playwright==1.58.0`。本機可用獨立環境 `artifacts\e2e-pw` 配 Windows 本機 Edge，毋須另下載 Chromium。套件須事先備妥。要單獨測試這個入口，可用 `python -B -X utf8 e2e/programme_test.py`。這項只使用假執行器，不會啟動瀏覽器、服務或模型。
- 演出機另用 `.\start-show.ps1 -Offline -Inference auto -CheckOnly` 預檢。按實際配置加 `-MirrorDir` 及 `-StudioDir`。
- 投影測試須先安裝伺服器依賴及備妥 `artifacts/e2e-static/` 內的 `index.html`、`admin.html`。程式只檢查必要前端檔是否存在，不會判斷建置是否最新。前端改動後請先自行建置，例子使用全新輸出路徑，再以 `--dist` 指向該路徑。
- 需要 Studio 的項目預設使用相鄰的 `../langcore-live2d-studio`，須備妥 Vite、設定及飯糰角色素材。可用 `--studio` 指定本機專案。瀏覽器預設 `--gpu default`，投影偵測預設 `--inference cpu`。可明確選 `--gpu software`、`--gpu d3d11` 或 `--inference auto`，比較效能時應沿用相同設定。
- `demo` 及 `dress` 須備妥 [示範粵語音庫](demo-speech.md) 的 `artifacts/demo-speech-v1/manifest.json` 及 `audio/`。子測試會再核對虛構名單、70 組角色和 802 個 WAV。毋須使用正式音庫。

```powershell
# 需要另建前端時才手動執行，先確認 product 依賴已在本機
$dist = Join-Path (Get-Location) ("artifacts/e2e-static-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
if (Test-Path -LiteralPath $dist) { throw "請選用新目錄" }
npm.cmd --offline --prefix product run build -- --output-path $dist
if ($LASTEXITCODE -ne 0) { throw "前端建置失敗" }
python -B -X utf8 e2e/programme.py --dist $dist --case stage video
```

## 各項會測甚麼

快速模式包括表內首六項。其餘可個別選用或用 `--full` 一次跑完。除 `stage`、`recovery`、`concurrency` 採減少動態效果，其餘投影測試均指定正常動效。

| 名稱 | 核對重點 | Studio |
| --- | --- | --- |
| `stage` | 首次解鎖、十人抽獎揭曉和頒獎 | 無 |
| `video` | 影片跟隨、手控、缺片、版面、`Shift+X` 靜音停片及斷線時本機急停 | 無 |
| `recovery` | 回應遺失、投影重載、重開後結果一致 | 無 |
| `concurrency` | 兩個後台操作同一虛構場次 | 無 |
| `listening_test` | 24 段測試音、五份假票和重複匯入 | 無 |
| `review_browser` | 逐句核音、篩選、續審及舊用途失效 | 無 |
| `races` | 雙台翻頁、待切模式、延遲指令、過期重試及備播復原 | 有 |
| `continuity`、`resync` | 延遲操作、補讀、播放中斷線後口型重接 | 有 |
| `introduce`、`shortcuts`、`rig` | 介紹方向、[聲卡、手勢及急停快捷鍵](shortcut-tests.md)、姿勢和渲染復原 | 有 |
| `show` | 抽獎、補抽和連續頒獎 | 有 |
| `demo` | 示範音庫、兩聲線及虛構讀名 | 有 |
| `modes` | 角色模式切換及鏡頭狀態 | 有 |
| `consistency`、`outage` | 稿件和讀名版本、服務失效後靜音及復原 | 無 |
| `safety` | 急停及手動復原 | 有 |
| `lipsync` | 聲音和 WebGL 嘴形時差 | 有 |
| `smoke`、`draw`、`awards` | 基本操作、抽獎補抽、頒獎分項 | 有 |
| `soak` | [五模式負荷測試](soak-test.md)，每模式 300 秒 | 有 |
| `dress` | [整場綵排](dress.md)，最少 1800 秒 | 有 |

## 包含本機示範素材的 30 項綵排

`--extended` 保留上面全部 24 項，另加六項本機瀏覽器測試。六項在長測前分開執行，各自寫入所在案例的 `results/`。缺少素材時只會列為 `blocked`，不下載相片、模型或語音，不會自行開啟實體裝置。`--full` 仍供上述 24 項使用。

| 額外案例 | 預先準備 | 核對甚麼 |
| --- | --- | --- |
| `demo_listening_browser` | [合成長句及混語](demo-listening.md) | 離線播放 18 段、尾音重聽、揭稿及匯出測試筆記 |
| `console_load` | [單雙控台負荷](console-load.md) | 由後台開獨立投影，輪詢、縮細、切換焦點、12 次急停、音檔更換及復原。無頭瀏覽器無法確認的失焦另列為 `review` |
| `landmarks` | [三份人像及 FFmpeg](detector-fixtures.md) | 面部、雙手、身體及雙腳的有效訊號，消失、重現與手動重連 |
| `crew` | [主版示範及 3A 備播](demo-speech.md#示範備播) | 單人女聲及雙人男聲，分別操作全部八種模式、兩人讀名、備播、急停及恢復 |
| `offline_preview` | [配對 Studio 產生的試音頁](voice-preview.md) | 420 個對白選項、8 次播放、主動停止、同句比較及重疊檢查 |
| `pose_browser` | [九段無聲主投影](pose-panel.md) | 臨時批次逐段解碼、全屏、鎖票、重開及再次匯出。這一項不收真人評分。整套 `--local-show` 要求 `--require-controls` 及同輪 `pose-capture.json`，單獨驗解碼仍可用舊片 |

在主庫根目錄執行，可用 `--voice-preview` 及 `--pose-clips` 改用其他本機成品。新六項使用測試程式自身指定的預設顯示卡、CPU 偵測及正常動態設定。

```powershell
python -B -X utf8 e2e/programme.py --extended --dry-run
python -B -X utf8 e2e/programme.py --case landmarks crew offline_preview pose_browser demo_listening_browser console_load --dist artifacts/e2e-static --out artifacts/extra-01
python -B -X utf8 e2e/programme.py --extended --dist artifacts/e2e-static --out artifacts/extended-01
```

## 本機演出綵排共 36 項

`--local-show` 包含 `--extended` 的 30 項，另加下表六項。建議預留約兩小時，長測依次為追蹤三種模式各五分鐘、五種模式各五分鐘及整場綵排最少三十分鐘。實際時間視乎本機效能和示範素材長度。新項目沿用各自的正常動效、預設瀏覽器顯示及 CPU 偵測設定。

| 案例 | 預先準備 | 檢查及報告 |
| --- | --- | --- |
| `standing` | 本機合成人像、[FFmpeg 及 Studio](detector-fixtures.md) | 執行 `landmarks.py --standing`，按面部、上半身、全身三種構圖檢查各部位同時有效、黑畫面、重現後仍鎖定、手動重連和校正。各模式保留 `channels.json` 及 `summary.json` |
| `motion_path` | 投影前端及 Studio | 將合成偵測結果送入實際角色渲染流程，核對左右眼、轉頭、抬手、踏步、身體升降和遮擋。保留 `summary.json` 及 `motion-trace.json` |
| `whole` | [全句試演](demo-whole.md)、原節奏包、3A 備播包、`artifacts/voice-picks-01.json` 和 Studio | 投影實播男女聲各三句，另查其他配搭、虛構讀名及 3A 備播。從 `summary.json` 核對九次輸出、角色收口及十二個重音動作 |
| `whole_preview` | [私人 A/B 頁](demo-whole.md)、原節奏包和全句包 | 六組共十二段播放，以及切換、配對間隙取消、停聲和角色動作。保留 `result.json` |
| `room_browser` | [綵排室](rehearsal-room.md)、本機影片、比較頁及模板所連結的 19 個檔案 | 三種頁寬、離頁暫停、六組試音、匯出測試筆記及重開。只檢查席位連結，不讀取投票。保留 `result.json` |
| `tracked_soak` | 合成人像、FFmpeg、Studio | 三種追蹤模式各 300 秒，核對實際偵測及翻頁。保留 `tracked.json` 和各模式報告。 |

在專案根目錄先預覽，再預檢所選素材。可以單跑離線頁或六個附加案例。

```powershell
python -B -X utf8 e2e/programme.py --local-show --dry-run
python -B -X utf8 e2e/programme.py --local-show --check-only --voice-preview artifacts/onigiri-voice-v2.html
python -B -X utf8 e2e/programme.py --case whole_preview room_browser --out artifacts/local-pages-01
python -B -X utf8 e2e/programme.py --case standing motion_path whole whole_preview room_browser tracked_soak --out artifacts/local-six-01
python -B -X utf8 e2e/programme.py --local-show --dist artifacts/e2e-static --room-page artifacts/rehearsal-room-02.html --whole-page artifacts/onigiri-whole.html --pose-clips artifacts/pose-capture-admin-01/clips --out artifacts/local-show-01
```

- 綵排室和私人 A/B 頁須直接放在 `artifacts/`，綵排室檔名須以 `rehearsal-room` 開頭。預檢會核對模板及連結檔案。
- `motion_path` 依次跑面捕、上半身和全身各兩輪，合共 34 次動作及 6 次應抑制動作的對照。另驗上半身取景時由肩膊帶動的兩個小踏步。由合成訊號至首次相符 WebGL 繪製的整體 P95 須不超過 200 毫秒。這段量度不包括攝影機取像、辨識或投影機顯示延遲。
- `whole` 核對每把聲的倒數「三、二、一」、揭曉、鼓掌及加碼邀請共六處，兩把聲共十二處。查看 `metrics.whole.played[].accents` 的 `deltaMs`，正值代表畫面較聲音遲。逐處用動作時間減語音起點，可早最多 100 毫秒或遲最多 150 毫秒。
- `standing` 和 `tracked_soak` 固定用 `artifacts/detector-fixtures/standing.png`。若另備一張 1024 × 1536 的合成人像，請用 `--standing-sha` 指定該圖的 64 位小寫 SHA-256。檔案上限為 8 MiB。全身須同時見面、軀幹、左右手和左右腳。上半身不計雙腳，面捕只計面部。
- 新六項的報告都放在該批次的 `案例名稱/results/`。兩個離線頁及 `motion_path` 只額外接受本次 `plan.json` 已列明、尚未使用的專屬輸出位置，單獨呼叫原程式時的輸出限制不變。
- 追蹤長測要求三種模式完整、各達 300 秒、量度與原始取樣相符。只有一種模式或較短的試跑不能當作完整結果。各部位同時有效的回報比例低於 95%、有效回報間距超過 1 秒、曾要求重連，或[畫面及聲音指標](soak-test.md)未達標，均須覆核。子程序退碼 3 仍會檢查報告，資料齊全才列入 `review`。

## 心跳、快捷鍵及第二個後台

兩項均使用隔離主投影，不需 Studio、實體相機。第一項模擬耗時超過心跳租約的量度，另故意阻塞測試端請求驗證投影切斷輸出。第二項測試操作欄位擁有焦點時的保護、兩台同步和本機草稿。視窗前後切換另見[焦點測試](console-load.md)。

`control_focus.py` 驗證編輯時鍵盤急停受阻、按 Tab 到按鈕後 `Shift+X` 有效。另手動核對非文字 `<input>`（勾選框、滑桿）不擋快捷鍵，已安裝角色組合時切換聲線、性格或情緒應送 `set-preset`。`drawKeyLocked` 防誤抽及鎖定時急停另跑下方遮擋測試。

~~~powershell
python -B -X utf8 e2e/meter_continuity.py --dist artifacts/e2e-static --out artifacts/meter-01
python -B -X utf8 e2e/control_focus.py --dist artifacts/e2e-static --out artifacts/focus-01
~~~

## 角色重連、道具及待播表情

以下兩項使用隔離虛構場次、配對 Studio 及前端，分別核對表情順序和[二十句自動主持](automatic-host.md)。

~~~powershell
python -B -X utf8 e2e/visual_order.py --dist artifacts/e2e-static --out artifacts/visual-order-01
python -B -X utf8 e2e/automatic_rehearsal.py --dist artifacts/e2e-static --out artifacts/automatic-01
~~~

## 另外核對全句語音、過場及讀名起點

- [二十句自動主持](automatic-host.md#端對端核對)用兩次新場，分別測女聲、男聲先開獎。兩段均完整走十人抽獎、待換角色、補抽、頒獎及穩定讀名。
- [離線綵排室](rehearsal-room.md)的 `--extra` 版本檢查三段影片切換、啟動指令和十句 A/B，另測[22 組同稿比較](delivery-lab.md)。不會開啟真實評分或輸入裝置。
- `continuity` 也核對兩個控台在讀名頁末和換頁後的起點選擇，防止空白選項重讀第一個姓名。

## 啟動器、裝置橋接、互動與單機遮擋驗證

以下各組獨立執行，不計入 `programme.py` 的 6 項快速測試、`--full` 24 項、`--extended` 30 項或 `--local-show` 36 項。

先驗核心服務、前端、啟動器和橋接腳本。

```powershell
npm --prefix server test
npm --prefix product test
node --test e2e/launcher.test.cjs e2e/xiaomi_bridge.test.cjs
```

Xiaomi 13 Ultra [橋接腳本](../scripts/start-xiaomi-bridge.ps1)只傳鏡頭影像。依[橋接指引](audio-recovery.md)核對 OBS Virtual Camera。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\start-xiaomi-bridge.ps1 -CheckOnly
```

互動及雲端套件分開測。最後一行須先按[互動操作卡](../interaction/docs/operator-interaction-runbook.md)備妥閒置的 `-Rehearsal` 場次（未上鎖、無主投影）。Node 22+ 經 CDP 控制有畫面的 Chrome 或 Edge，核對舞台鍵盤鎖、單機遮擋及 `Shift+X` 急停。

```powershell
npm --prefix interaction test
npm --prefix interaction/cloud test
npm --prefix interaction run drill:occlusion -- --duration-sec 600 --switch-interval-sec 60 --out "$env:TEMP\occlusion.json"
```

Python 單元測試按 [CI](ci.md) 分組執行。

```powershell
python -B -X utf8 -m unittest discover -s e2e -p "*_test.py"
python -B -X utf8 -m unittest discover -s server/scripts -p "test_*.py"
python -B -X utf8 -m unittest discover -s scripts -p "test_*.py"
```

## 如何讀取結果

要比較另一部演出電腦，請用[離線綵排比較報告](machine-report.md)。按同一負載和門檻重跑，只需帶走匿名數值檔。

先看 `programme.json` 的 `cases` 和 `notRun`。每完成一項，該項目錄即有 `status.json` 和 `run.log`。投影測試另保留原有 `summary.json`、截圖和量度紀錄。兩個獨立頁面只保留執行記錄，不保留測試票或核准檔。根目錄的 `plan.json` 有完整參數及本機路徑，請留在受控環境。缺檔或某項失敗不會阻止其他獨立測試，可修正後用 `--case` 選跑。

| 退碼 | 含義 |
| --- | --- |
| 0 | 所選軟件測試均為 `passed`，或預覽成功 |
| 1 | 有 `failed` 或 `blocked`。先查看該項的 `run.log` |
| 2 | 參數不合用，或無法建立全新輸出目錄 |
| 3 | 無失敗，但延遲、嘴形、負荷、視窗焦點列為 `review`。請逐項查看 `notes` 和原始報告 |
| 130 | 執行途中收到中斷，當前項標示 `interrupted`，後續項目列入 `notRun` |

快速測試及長測都只反映合成場次的軟件行為。真人粵語聽感、聲線辨認、現場音響延遲、相機追蹤、投影和操作員簽收仍須另行驗收。
