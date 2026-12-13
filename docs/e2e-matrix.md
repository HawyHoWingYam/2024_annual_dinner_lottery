# 本機離線綵排測試清單

[programme.py](../e2e/programme.py) 把既有測試逐項串行執行。每次另開瀏覽器工作階段，使用臨時虛構名單、合成聲音、虛擬咪和測試圖案鏡頭。測試音量已靜音。抽獎、Studio 與變聲服務只在本機迴路連線。入口不會下載、重建前端、安裝模型、改動正式場次或覆寫舊報告。

## 日常重跑

在專案根目錄執行。預覽只需 Python 標準庫，不檢查前端、瀏覽器、模型或試音檔，也不建立目錄。自動選檔在預覽以 `<auto:artifacts/voice-pilot-v1/matched>` 標示，實跑才會選取。

```powershell
# 預覽六個快速項目
python -B -X utf8 e2e/programme.py --dry-run

# 執行快速測試
python -B -X utf8 e2e/programme.py

# 只驗兩個離線核音頁，不用前端、Studio 或模型
python -B -X utf8 e2e/programme.py --case listening_test review_browser

# 按指定次序測試，重複名稱只跑一次
python -B -X utf8 e2e/programme.py --case stage video --case concurrency

# 先預覽全部 27 項，確認可預留超過一小時才實跑
python -B -X utf8 e2e/programme.py --full --dry-run
python -B -X utf8 e2e/programme.py --full
```

`--case`、`--full` 和 `--extended` 只選一項。上述每次真正執行都會建立 `artifacts/e2e-<UTC時間>-<隨機編號>/`，開始及結束時會列出位置。可用 `--out artifacts/新目錄名稱` 指定另一個尚未存在的目錄。

## 開跑前準備

- 實跑沿用 [CI 所列環境](ci.md) 的 Node.js、Python、Playwright 和本機 Edge 或已安裝 Chromium。套件須事先備妥。要單獨測試這個入口，可用 `python -B -X utf8 e2e/programme_test.py`。這項只使用假執行器，不會啟動瀏覽器、服務或模型。
- 除兩個獨立核音頁外，須先安裝伺服器依賴及備妥 `artifacts/e2e-static/` 內的 `index.html`、`admin.html` 和 `mc-voice-worklet.js`。程式只檢查必要檔是否存在，不會判斷建置是否最新。前端改動後請先自行建置，例子使用全新輸出路徑，再以 `--dist` 指向該路徑。
- 需要 Studio 的項目預設使用相鄰的 `../langcore-live2d-studio`，須備妥 Vite、設定及飯糰角色素材。可用 `--studio` 指定本機專案。瀏覽器預設 `--gpu default`，投影偵測預設 `--inference cpu`。可明確選 `--gpu software`、`--gpu d3d11` 或 `--inference auto`，比較效能時應沿用相同設定。
- 需要變聲的項目預設使用 `artifacts/mc-onnx/Scripts/python.exe`，可用 `--voice-python` 指定其他已備妥依賴的本機 Python。請預先準備 [LLVC 原檔及 416 點副本](live-voice-blocks.md)。缺少其中一份便會列為 `blocked`，避免綵排時建立衍生模型。
- `demo` 及 `dress` 須備妥 [示範粵語音庫](demo-speech.md) 的 `artifacts/demo-speech-v1/manifest.json` 及 `audio/`。子測試會再核對虛構名單、70 組角色和 802 個 WAV。毋須使用正式音庫。
- `continuity`、`resync`、`races`、`latency`、`dress` 使用合成粵語作虛擬咪輸入。入口只在 `artifacts/voice-pilot-v1/matched/` 依檔名排序，選取第一份內容雜湊吻合六段已知公開試音之一的 WAV。亦可明確以 `--mic-wav` 指定本機合成樣本，須為非空白單聲道 16-bit PCM WAV，大小不超過 16 MiB。指定檔只核對格式，請勿使用私人錄音。其他測試沿用瀏覽器測試音。

```powershell
# 需要另建前端時才手動執行，先確認 product 依賴已在本機
$dist = Join-Path (Get-Location) ("artifacts/e2e-static-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
if (Test-Path -LiteralPath $dist) { throw "請選用新目錄" }
npm.cmd --offline --prefix product run build -- --output-path $dist
if ($LASTEXITCODE -ne 0) { throw "前端建置失敗" }
python -B -X utf8 e2e/programme.py --dist $dist --case stage video

# 指定本機已有的公開合成樣本
$mic = "artifacts/voice-pilot-v1/matched/54d9c25034d071977bb400092a611b25ad84f0c517a4748acf5a52a4c6348e9d.wav"
python -B -X utf8 e2e/programme.py --case latency resync --mic-wav $mic
```

## 各項會測甚麼

快速模式包括表內首六項。其餘可個別選用或用 `--full` 一次跑完。除 `stage`、`recovery`、`concurrency` 採減少動態效果，其餘投影測試均指定正常動效。

| 名稱 | 核對重點 | Studio | 變聲 |
| --- | --- | --- | --- |
| `stage` | 首次解鎖、十人抽獎揭曉和頒獎 | 無 | 無 |
| `video` | 影片跟隨、手控、缺片及版面 | 無 | 無 |
| `recovery` | 回應遺失、投影重載、重開後結果一致 | 無 | 無 |
| `concurrency` | 兩個後台操作同一虛構場次 | 無 | 無 |
| `listening_test` | 24 段測試音、五份假票和重複匯入 | 無 | 無 |
| `review_browser` | 逐句核音、篩選、續審及舊用途失效 | 無 | 無 |
| `races` | 雙人同時翻頁、待接手、交還、過期繼續及重新請求 | 有 | 有 |
| `continuity`、`resync` | 延遲操作、補讀、變聲中斷後口型重接 | 有 | 有 |
| `introduce`、`shortcuts`、`rig` | 介紹方向、熱鍵、姿勢和渲染復原 | 有 | 無 |
| `show` | 抽獎、補抽、變聲接手和連續頒獎 | 有 | 有 |
| `demo` | 示範音庫、兩聲線及虛構讀名 | 有 | 無 |
| `modes` | 六模式互換、攝影機訊號消失及手動接管 | 有 | 有 |
| `consistency`、`outage` | 稿件和讀名版本、服務失效後靜音及復原 | 無 | 有 |
| `latency`、`safety` | 兩把聲的軟件延遲、三條音路各 20 次急停 | 有 | 有 |
| `handoffs`、`lipsync` | 逐人交接、聲音和 WebGL 嘴形時差 | 有 | 有 |
| `voice` | 變聲與交回控制 | 無 | 有 |
| `smoke`、`draw`、`awards` | 基本接手、抽獎補抽、頒獎分項 | 有 | 有 |
| `soak` | [六模式負荷測試](soak-test.md)，每模式 300 秒 | 有 | 有 |
| `dress` | [整場綵排](dress.md)，最少 1800 秒 | 有 | 有 |

## 包含本機示範素材的 33 項綵排

`--extended` 保留上面全部 27 項，另加六項本機瀏覽器測試。六項在長測前分開執行，各自寫入所在案例的 `results/`。缺少素材時只會列為 `blocked`，不下載相片、模型或語音，不會自行開啟實體裝置。`--full` 仍供上述 27 項使用。

| 額外案例 | 預先準備 | 核對甚麼 |
| --- | --- | --- |
| `demo_listening_browser` | [合成長句及混語](demo-listening.md) | 離線播放 18 段、尾音重聽、揭稿及匯出測試筆記 |
| `console_load` | [單雙控台負荷](console-load.md) | 由後台開獨立投影，輪詢、縮細、切換焦點、12 次急停、音檔更換及復原。無頭瀏覽器無法確認的失焦另列為 `review` |
| `landmarks` | [三份人像及 FFmpeg](detector-fixtures.md) | 面部、雙手、身體及雙腳的有效訊號，消失、重現與手動重連 |
| `crew` | [主版示範及 3A 備播](demo-speech.md#示範備播) | 單人女聲及雙人男聲，分別操作全部九模式、兩人讀名、備播、急停及恢復 |
| `offline_preview` | [配對 Studio 產生的試音頁](voice-preview.md) | 420 個對白選項、8 次播放、主動停止、同句比較及重疊檢查 |
| `pose_browser` | [九段無聲主投影](pose-panel.md) | 臨時批次逐段解碼、全屏、鎖票、重開及再次匯出。這一項不收真人評分 |

在主庫根目錄執行，可用 `--voice-preview` 及 `--pose-clips` 改用其他本機成品。新六項使用測試程式自身指定的預設顯示卡、CPU 偵測及正常動態設定。

```powershell
python -B -X utf8 e2e/programme.py --extended --dry-run
python -B -X utf8 e2e/programme.py --case landmarks crew offline_preview pose_browser demo_listening_browser console_load --dist artifacts/e2e-static --out artifacts/extra-01
python -B -X utf8 e2e/programme.py --extended --dist artifacts/e2e-static --out artifacts/extended-01
```

## 如何讀取結果

先看 `programme.json` 的 `cases` 和 `notRun`。每完成一項，該項目錄即有 `status.json` 和 `run.log`。投影測試另保留原有 `summary.json`、截圖和量度紀錄。兩個獨立頁面只保留執行記錄，不保留測試票或核准檔。根目錄的 `plan.json` 有完整參數及本機路徑，請留在受控環境。缺檔或某項失敗不會阻止其他獨立測試，可修正後用 `--case` 選跑。

| 退碼 | 含義 |
| --- | --- |
| 0 | 所選軟件測試均為 `passed`，或預覽成功 |
| 1 | 有 `failed` 或 `blocked`。先查看該項的 `run.log` |
| 2 | 參數不合用，或無法建立全新輸出目錄 |
| 3 | 無失敗，但延遲、嘴形、負荷、視窗焦點或連續綵排的變聲緩衝列為 `review`。請逐項查看 `notes` 和原始報告 |
| 130 | 執行途中收到中斷，當前項標示 `interrupted`，後續項目列入 `notRun` |

快速測試及長測都只反映合成場次的軟件行為。真人粵語聽感、聲線辨認、真實咪高峰與音響延遲、相機追蹤、投影和操作員簽收仍須另行驗收。
