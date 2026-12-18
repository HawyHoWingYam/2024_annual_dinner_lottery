# Windows 本機演出啟動

在抽獎專案根目錄開啟 PowerShell。啟動器只監聽本機 `127.0.0.1`，不會開瀏覽器、要求相機或麥克風權限、下載模型或安裝套件。原有 `start-with-aimc.ps1` 保留，請勿同時執行兩套啟動器。

## 先做隔離綵排

```powershell
.\start-show.ps1 -Rehearsal -DemoVoices -CheckOnly
.\start-show.ps1 -Rehearsal -DemoVoices
```

這個入口用本機[粵語示範音庫](demo-speech.md)，包含兩把聲、五種性格、七種情緒和虛構得獎者。若另一部機未製作示範音庫，可在兩條命令都刪去 `-DemoVoices`，先用測試音走一次流程。若已備妥 `artifacts/demo-backup-v1`，在兩條命令同時加 `-DemoBackup` 可一併試聽 3A 的示範人聲。想聽飯糰一口氣演繹倒數、祝賀及加碼，可另加 `-DemoWhole`，在後台選「元氣」及「興奮」。加埋合照及補抽請用 `-DemoVoices -DemoWhole -DemoExtra`。六句版和十句版分開建包，`-DemoExtra` 不會自動選擇舊版。新場需預先建好[獨立試演包](demo-whole.md)，也可直接開該頁的離線聲畫對照。有 `demo-whole-v3` 時可用 `-Rehearsal -DemoAuto` 試[自動開獎、單人及多人祝賀、補抽和頒獎開場](automatic-host.md)。它自動包含試演聲卡的三個選項，`-DemoBackup` 及 `-EnableDevices` 仍要獨立選擇。所有綵排均不會發佈或核准正式音檔。

等候終端出現 `"event":"ready"`。在同一部電腦開啟[管理台](http://127.0.0.1:18888/admin.html)，按「開啟獨立投影」。若瀏覽器攔截或開成分頁，按住 Shift 再按連結，或用獨立視窗開[投影](http://127.0.0.1:18888/)。把投影視窗移到大螢幕，保持可見。切到同一視窗其他分頁可能令投影停格，詳見[單雙控台比較](console-load.md)。自訂埠時採用終端列出的 Admin 和 Stage 網址。保留 PowerShell 視窗，停機前先完成或中止播報，輸入 `stop` 按 Enter 或按 Ctrl+C，等候 `"event":"stopped"`。

| 項目 | `-Rehearsal` 隔離綵排 | 正式啟動 |
| --- | --- | --- |
| 名單及結果 | 每次在系統暫存區建立獨立 `mc-e2e-*` 目錄，內有 32 人合成名單和測試獎項 | 使用 `server/data` 和 `server/cache`，或指定的活動資料及結果目錄 |
| 播報及影片 | 加 `-DemoVoices` 可聽 70 組示範。加 `-DemoVoices -DemoBackup` 可試 3A 的示範 MP3。缺少相應選項的主版或備援為測試音，停用網上合成。範例刻意保留兩個缺影片的提示 | 使用活動音庫及影片。正式演出加 `-Offline`，缺檔會停聲及提示 |
| 相機及咪 | 預設兩個網頁及 Studio 都禁用相機及咪。加 `-EnableDevices` 後仍要操作員手動啟用，Studio 始終收不到原咪 | 啟動器不取用裝置。操作員在網頁內另行啟用並授權所需裝置 |
| 重啟 | 預設開新場次。指定原 `-RehearsalDir` 才沿用同一組測試資料 | 沿用當前活動結果。已抽出但未完成展示的一輪會標示為中斷，操作員先核對紀錄，再決定重播 |

### 只練 3B 手選影片

在 PowerShell 逐行執行。預檢成功後才執行第二行。這組命令毋須 Studio、變聲服務或示範音庫，咪及相機保持關閉。

```powershell
.\start-show.ps1 -Rehearsal -DemoVideo -NoStudio -NoVoice -CheckOnly
.\start-show.ps1 -Rehearsal -DemoVideo -NoStudio -NoVoice
```

1. 等候 `ready`，開啟管理台及獨立投影，在主投影解鎖音訊。確認管理台顯示綵排。
2. 在管理台按 **Shift + 8** 選 3B，確認顯示「影片待選」。這一步不會播放影片。
3. 在影片清單找到 `3B-practice.webm`，按「全屏播」。核對主投影的六秒綵排字卡、進度及三聲輕提示音。再按「角落播」試小視窗，並試一次手動停止。
4. 確認停片後仍為 3B。先核對正在進行的環節及播報位置，再手動切回需要的模式。兩個範例獎項仍刻意缺片，練習片沒有綁定獎項。

`-DemoVideo` 只接受 `-Rehearsal`，可另配 `-DemoVoices -DemoBackup` 一併練習 3A 備播。單用音庫選項不會加入影片。啟動器會先核對隨附測試片的 SHA-256，取得場次鎖後才把影片放入該場暫存資料夾的 `data/videos`。預檢不會複製影片。沿用已含練習片的 `-RehearsalDir` 要再加 `-DemoVideo`，同檔直接重用，同名異檔會中止啟動。要移除練習片，請省略 `-RehearsalDir` 和 `-DemoVideo` 開新場。

請勿把練習片上傳或複製到活動目錄。正式啟動時若影片目錄有這個保留檔名或內容完全相同的改名影片，啟動器會拒絕開場。請保留原檔並核對所選目錄。

### 試用電腦鏡頭及變聲

要用 USB 咪、耳機咪或電腦鏡頭做隔離綵排，先關閉上一場，用 `.\start-show.ps1 -Rehearsal -DemoVoices -EnableDevices` 啟動。先接耳機，投影頁手動解鎖音訊。若會用追蹤，先在導播台「咪高峰、鏡頭與演出監測」按「預載追蹤模型」，等候顯示已預載，再選輸入及輸出試咪。這一步只在本機載入偵測模型，毋須授權咪或鏡頭。若未能預載，可重試或先用無鏡頭模式。預載不會自行切換模式，重新載入主投影後需要再做。未見「可以講嘢」先等候。變聲器故障只會停止變聲及報警，操作員手動選擇接下來的主持方式。`-NoVoice` 會繼續禁止咪，`-NoStudio` 會停用角色和鏡頭控制。只有隔離綵排可加 `-EnableDevices`。

### 重開同一場綵排

要核對中斷復原，在綵排完成一次抽獎後停機，從 `ready` 複製 `rehearsalDir` 的路徑，或以實際資料夾名稱取代下例的 `XXXXXX`。重新啟動後比對管理台同一輪編號、得獎資料和狀態，毋須再抽。

```powershell
.\start-show.ps1 -Rehearsal -DemoVoices -RehearsalDir "$env:TEMP\mc-e2e-XXXXXX"
```

沿用目錄時必須保持 `-DemoVoices`、`-DemoWhole`、`-DemoExtra`、`-DemoAuto` 及 `-DemoBackup` 的原有選擇。若要換音庫，請另開新場。綵排只接受系統暫存目錄直屬的 `mc-e2e-*` 空目錄，或由此工具建立並有合成標記的測試目錄，拒絕連結、`-DataDir` 及 `-CacheDir`。程式保留該目錄以便復查。綵排可驗證離線抽獎及播放，也可配合手動啟用的裝置試用收音及動作。會場延遲、收音和正式名單仍要在實際設備逐項驗收。

## 正式啟動

先確認現有活動已停機，按[活動備份指引](event-backup.md)建立及核對備份。若用預設活動路徑，執行下列命令。

```powershell
.\start-show.ps1 -Offline -CheckOnly
.\start-show.ps1 -Offline
```

自訂活動路徑需成對提供。採用分開的本機目錄，避免誤選空白的結果資料夾。啟動前核對 `eventData` 的參加人數、結果筆數及版本。結果不符時先停機檢查，保留所有原檔。

```powershell
$showRoot = Join-Path $env:LOCALAPPDATA 'HanaMusubiShow'
$show = @{
    DataDir = Join-Path $showRoot 'data'
    CacheDir = Join-Path $showRoot 'cache'
}
.\start-show.ps1 @show -Offline -CheckOnly
.\start-show.ps1 @show -Offline
```

**正式啟動會使用真實活動資料。** 正式伺服器可寫入設定、更新中斷狀態、重建稽核及儲存抽獎結果。使用 `-CheckOnly` 作唯讀準備檢查。只有啟動器建立的同一結果目錄鎖可阻止第二個啟動器同時寫入。其他舊式啟動指令不共用該鎖，請先關閉。

**演出前核對「語音 · 限本機」。** `-Offline` 禁止語音合成及預製請求連接網上服務，介面會隱藏預製按鈕。綵排固定採用這個設定。正式模式省略該參數時，可按舊規則合成固定預設語句。啟動器會拒絕將帶綵排標記的資料或場次當作正式路徑。離線設定只管語音，不會關閉電腦網絡。場地驗收另須斷開外網再冷啟。

**核對同名同事。** 同一部分內，顯示部門及姓名相同的兩行，請各自填入不同的 `winner_id`。如外部改動令頒獎名單有誤，後台暫停顯示音檔覆蓋率，修正及再核對位置後才可繼續。操作步驟見[現場操作卡](operator-card.md)。

### 演出前整合預檢與 Xiaomi A08 橋接驗證

開場前用 `scripts/show-day-preflight.ps1` 唯讀檢查 Node.js、Python、GPU、磁碟空間、快取及互動資料。加 `-CheckVoicePacks` 核對主音庫及 3A 備援音庫（`--edge`）。用小米手機接駁 OBS 時，加 `-IncludeXiaomi` 一併檢查橋接。下例按需要選一行，`-Format` 預設為 `both`，同時顯示 JSON 及 Markdown。

```powershell
.\scripts\show-day-preflight.ps1 -CheckOnly -CheckVoicePacks -Format both
.\scripts\show-day-preflight.ps1 -CheckOnly -CheckVoicePacks -Format json
.\scripts\show-day-preflight.ps1 -CheckOnly -CheckVoicePacks -IncludeXiaomi -Format markdown
```

另用 `scripts/qualify-xiaomi-a08.ps1` 驗證橋接。第一行只做唯讀檢查。**切勿在同一條命令把 `-CheckOnly` 與 `-SoakSeconds`（大於 0）、`-JsonOut` 或 `-MarkdownOut` 合用。**

```powershell
.\scripts\qualify-xiaomi-a08.ps1 -CheckOnly
```

要連續監測手機溫度及電量，另行執行下例測試 30 分鐘。`-SoakSeconds` 可設 0 至 7200 秒，`-OutputFormat` 可選 `json`、`markdown` 或 `both`。音訊有問題時請看[復原指引](audio-recovery.md)。

```powershell
.\scripts\qualify-xiaomi-a08.ps1 -SoakSeconds 1800 -OutputFormat both
```

## 必要環境及選項

- Node.js 22 或以上，預先安裝抽獎 `server` 依賴。從原始碼建置時需要 `product` 鎖定版本的依賴。
- Studio 預設使用相鄰的 `..\langcore-live2d-studio`、已安裝的 Vite 及 `onigiri_mc` v2 角色。可用 `-StudioDir` 指向另一份完整本機專案。只開前端及 Agent 橋接，不開手機、桌面寵物或遠端連線外掛。
- 即時變聲預設執行 `artifacts\mc-onnx\Scripts\python.exe` 及 `server\scripts\live_voice.py`。LLVC 使用 CPU，預設檔案為 `artifacts\llvc\KoeAI-LLVC.llvc.onnx`。啟動時會用已驗證的來源離線產生同一目錄的 `KoeAI-LLVC-416.llvc.onnx`，每批 26 毫秒。兩檔均有 SHA-256 檢查。內置版本在記憶體合併編碼器狀態並比對執行版本雜湊。詳見[變聲區塊驗證](live-voice-blocks.md)。
- `-LotteryPort`、`-StudioPort` 和 `-VoicePort` 分別預設為 18888、5173 和 19982。啟用中的服務須用不同埠，範圍為 1024 至 65535。遇到佔用會報錯退出，請核對現有程式，或明確改用另一組埠。

| 啟動參數 | 服務及介面 |
| --- | --- |
| 無額外開關 | 啟用抽獎、Studio 及 LLVC |
| `-NoVoice` | 停用即時變聲及咪，保留 Studio 及現成播報 |
| `-NoStudio` | 停用角色渲染及追蹤，保留抽獎、音訊及 LLVC |
| `-NoStudio -NoVoice` | 不需 Studio、Python 或模型，保留抽獎及活動媒體 |

```powershell
.\start-show.ps1 -Rehearsal -NoStudio -NoVoice -LotteryPort 28888
.\start-show.ps1 -Rehearsal -LotteryPort 28888 -StudioPort 25173 -VoicePort 29982
```

關閉服務須由操作員明確選擇。若已啟動的子服務失去連線，終端會警告，不會自行重啟、切換模式或改用其他聲線。請先在管理台確認當前狀態，再手動選擇合適的備用演出方式。

### 啟動參數速查

| 參數 | 用法及限制 |
| --- | --- |
| `-Offline`、`-CheckOnly` | 限本機語音、只做預檢。正式場先用兩者，通過後只移除 `-CheckOnly`。 |
| `-DataDir`、`-CacheDir` | 正式場成對指定，預設 `server\data`、`server\cache`。 |
| `-MirrorDir <dir>` | 正式場非同步[即時 USB 鏡像](event-backup.md)，省略時讀 `MIRROR_DIR`。用獨立本機路徑，不與活動或專案目錄重疊，沿途不得有符號連結或 junction。綵排禁用此參數，忽略環境變數。 |
| `-Rehearsal`、`-RehearsalDir` | 建隔離場、指定重開目錄。示範組合見上文 `-DemoVoices`、`-DemoWhole`、`-DemoExtra`、`-DemoAuto`、`-DemoBackup`、`-DemoVideo`。 |
| `-EnableDevices` | 只限綵排，容許手動開咪及鏡頭。`-NoVoice` 仍禁咪，`-NoStudio` 仍停用角色及鏡頭。 |
| `-Inference auto` 或 `cpu` | 預設 `auto`。GPU 變聲引擎不可用 `-Inference cpu`。 |
| `-VoiceEngine llvc` | 預設 LLVC，CPU，每批 416 個樣本／26 ms。明確指定任何引擎均不可配 `-NoVoice`。 |
| `-VoiceEngine meanvc2-cuda` | Blackwell 預設 CPU／CUDA 混合執行，每批 640 個樣本／40 ms。限後台無返聽模式（約 230 ms，勿開耳機返聽）。 |
| `-VoiceEngine rvc-cuda` | GPU CUDA，必須用 `-Profiles` 指定以 SHA-256 鎖定模型的本機 JSON。 |
| `-VoicePython <path>` | 預設 `artifacts\mc-onnx\Scripts\python.exe`。依引擎選下列 CPU、GPU 或 PyTorch CUDA + cuDNN 環境。 |
| `-MeanvcModels <dir>` | 預設 `artifacts\meanvc2-pilot`。三個 `-Meanvc` 選項只適用於 `-VoiceEngine meanvc2-cuda`。 |
| `-MeanvcAnchors <dir>` | 預設 `artifacts\mc-two-01`。不可與 `-Profiles` 同時指定。 |
| `-MeanvcSteps` | 選 `1` 或 `2`，預設 `2`。 |
| `-Rebuild`、`-NoBuild`、`-DistDir` | 強制重建不可配後兩者。詳見下文前端檢查。 |

別名：`-Port` 對應 `-LotteryPort`，`-Live2dPort`、`-Live2dDir` 對應 `-StudioPort`、`-StudioDir`，`-Profile` 或 `-VoiceProfiles` 對應 `-Profiles`，`-RebuildFrontend` 對應 `-Rebuild`。

以下 `$mirrorDir` 只供本機測試。演出當日改用實體 USB 隨身碟上的專用資料夾，重新插入時保持相同磁碟代號及路徑。

```powershell
$mirrorDir = Join-Path $env:LOCALAPPDATA 'HanaMusubiMirror'
.\start-show.ps1 -Offline -Inference cpu -MirrorDir $mirrorDir -CheckOnly
.\start-show.ps1 -Rehearsal -EnableDevices -VoiceEngine meanvc2-cuda -MeanvcModels 'artifacts\meanvc2-pilot' -MeanvcAnchors 'artifacts\mc-two-01' -MeanvcSteps 2 -CheckOnly
.\start-show.ps1 -Offline -VoiceEngine rvc-cuda -Profiles 'artifacts\rvc\rvc-pth.json' -VoicePython 'artifacts\voice-gpu-py312\Scripts\python.exe' -CheckOnly
```

**舊入口 `start-with-aimc.ps1`** 委派給 `start-show.ps1`，轉交 `-Offline`、`-CheckOnly`、`-Inference`、`-MirrorDir`、`-LotteryPort` 及 `-RebuildFrontend`（轉為 `-Rebuild`）。Studio 就緒才把 `-Live2dPort`、`-Live2dDir` 轉為對應 Studio 參數，否則加 `-NoStudio`。指定 `-NoVoice` 或變聲 Python 缺失、匯入失敗或逾時就用 `-NoVoice`，否則轉交所選 `-VoicePython`、`-VoiceEngine`、`-Profiles`、`-MeanvcModels`、`-MeanvcAnchors`、`-MeanvcSteps`。正式場直接用 `start-show.ps1`，切勿並行。

### RTX 5060 Ti（Blackwell `sm_120`）雙 Python 3.12 環境

用獨立安裝的 Python 3.12 在本機分開建立兩個 venv。切勿搬用筆電的 CUDA 12.4 環境。以下只在初裝時執行。

```powershell
py -3.12 -m venv artifacts\mc-onnx
py -3.12 -m venv artifacts\voice-gpu-py312
.\artifacts\mc-onnx\Scripts\python.exe -m pip install -r server\scripts\requirements-voice-gpu.txt
```

若由 `uv` 管理獨立版 Python 3.12，可用 `uv venv --python 3.12 artifacts\mc-onnx` 及 `uv venv --python 3.12 artifacts\voice-gpu-py312` 取代首兩行。要沿用第三行的 `python.exe -m pip`，建立環境時加 `--seed` 安裝 pip。

- **環境 A　即時變聲 ONNX Runtime**　`artifacts\mc-onnx` 不裝 PyTorch。GPU 版用上列清單（`onnxruntime-gpu==1.23.2`、`nvidia-cudnn-cu12`、CUDA 12 DLL、`numpy`、`soundfile`、`websockets`），供預設 LLVC、MeanVC2 及 RVC `rvc-onnx-v1`。純 CPU 跑 LLVC 時，最後一行改用 `server\scripts\requirements-voice.txt`，兩份清單只選一份。
- **環境 B　離線合成及對齊**　`artifacts\voice-gpu-py312` 另裝原生支援 `sm_120` 的 PyTorch 2.7+（`cu128`）、`transformers`、`pycantonese`、`pyloudnorm` 等，按[音庫製作指引](voice-production.md)執行 `render_voice_gpu.py`、`align_visemes.py`。要用 `rvc-pth-v2`，另確認 CUDA、cuDNN、`rvc.load_cuda_synthesizer`、`numpy`、`soundfile`、`websockets` 可用，再按上例指定 `-VoicePython`。

- **另設 Qwen 合成環境**　離線製作 CC0 粵語音庫（`hk-qwen3-tts`／`qwen3-tts`）時，另建 Python 3.12 venv（如 `artifacts\qwen-tts-py312`），安裝 PyTorch `cu128`。把 `qwen-tts` 鎖定的 `transformers` 版本留在此環境，以免影響 `artifacts\voice-gpu-py312` 的 `align_visemes.py --backend ctc`。

**MeanVC2 混合執行**　在 Blackwell `sm_120`，`-VoiceEngine meanvc2-cuda` 預設以 CPU 多執行緒執行動態 INT8 編碼器 `content_80ms.onnx`，以 CUDA 執行流模型 `dit_40ms.onnx` 和聲碼器 `vocoder.onnx`，並設 RMS 靜音閘。模型只讀取一次，以同一份位元組驗證 SHA-256 及載入，避免核對後檔案被替換。RTX 5060 Ti 每批運算約 14–16 ms，咪至 PA 仍約 230 ms，只限後台無返聽操作。

**首次冷啟動 PTX JIT（探針逾時 90 秒）**　這套 `onnxruntime-gpu==1.23.2` 在 `sm_120` 沒有預編 cubin 可用，首次 CUDA 推論靠 CUDA 12 PTX 即時編譯，約 30 秒寫入 `%APPDATA%\NVIDIA\ComputeCache`。啟動器保留 NVIDIA 快取，勿預設 `CUDA_CACHE_DISABLE=1`。`CUDAExecutionProvider` 探針最多等 90 秒，CPU 探針 15 秒。暖機後重複預檢或啟動時，探針通常少於 1 秒（約 0.4 秒），整體啟動另計。

**預檢與啟動時限**　`-Inference auto` 下，`llvc` 必須通過 CPU 探針，CUDA 探針結果獨立列出。`rvc-pth-v2` 預檢會在 CUDA 實際執行 2×2 矩陣乘法，可及早發現不支援 `sm_120` 的舊版 PyTorch 套件。`meanvc2-cuda` 和 `rvc-cuda` 的服務啟動時限為 120 秒，長於冷啟動探針的 90 秒。Studio 和 LLVC 各為 45 秒。

更新驅動或換機後，開場前在 GPU 環境先跑 `.\start-show.ps1 -Offline -Inference auto -CheckOnly` 預熱。用 MeanVC2 時加 `-VoiceEngine meanvc2-cuda`。

### 指定變聲角色

```powershell
.\start-show.ps1 -Rehearsal -Profiles 'artifacts\llvc\profiles.json' -CheckOnly
.\start-show.ps1 -Rehearsal -Profiles 'artifacts\llvc\profiles.json'
```

以下為 LLVC 設定。省略 `-Profiles` 時，三個角色採用同一個參考音色的不同處理，仍須由負責人試聽和確認演出授權。`-Profiles` 接受 UTF-8 JSON，可只列明已核准的角色。欄位 `file` 可用本機絕對路徑或相對於 JSON 目錄的檔名，`sha256` 需要填寫該模型的完整小寫 SHA-256，`ratio` 可省略，範圍 0.6 至 1.3。下例的校驗值為提示字樣，使用前須替換。

```json
{
  "male_host": {
    "file": "approved-host.llvc.onnx",
    "sha256": "replace-with-64-lowercase-hex-digits",
    "ratio": 1
  }
}
```

只接受 `female_lively`、`female_warm`、`male_host`。指定檔案不存在、格式不符、校驗失敗或模型不相容時，啟動會中止。只列一個角色時只載入該角色，請在管理台選用相同角色後試音。未載入的聲線不會自動換成預設聲線。不可同時指定 `-Profiles` 及 `-NoVoice`。

只調整已選聲線接咪時的音量，請看[後台校準及離線對照](whole-handoff.md)。更換音訊裝置或重啟主投影後由 0 dB 再試聲。

### 前端、檢查及故障處理

- `-DataDir`、`-CacheDir`、`-MirrorDir` 均不可與 `artifacts/show-dist` 重疊。路徑含空格時請用引號包住整個參數值。為安全傳遞 Windows PowerShell 5.1 參數，`start-show.ps1` 會移除路徑末尾的 `\` 或 `/`（保留磁碟根目錄），並拒絕內含 `"` 的值。
- `verifyData()` 會按 `state.records` 重建稽核內容，與現有 `lottery_results.csv` 逐位元組比對。若 `auditPending` 為真，先核對主檔及得獎紀錄，再按[備份指引](event-backup.md)處理。
- `-CheckOnly` 暫時測試能否綁定本機埠、核對所需檔案、版本和模型校驗值。正式模式另核對 CSV 及現有抽獎狀態。它不會建置、建立綵排資料、啟動常駐服務或跑完整變聲模型，但會按環境執行推論探針。`build.mode` 為 `needed` 表示下次啟動仍需建置。
- 正常啟動按原始碼及鎖檔的 SHA-256 比對已建置版本，重新驗證輸出後才重用。需要時在 `artifacts/show-dist` 下建立獨立的新版本及 Vite 暫存目錄，不會清除 `product/dist` 或覆蓋上一版。舊版本保留以便核對，演出前留意磁碟空間。
- `-Rebuild` 強制建立新版。`-NoBuild` 找不到可重用的版本時會中止。`-DistDir` 指定可信、單獨存放的預建網頁目錄，只做檔案結構和介面版本檢查，不會比對本機原始碼。該目錄會用於網站公開內容，切勿混入名單、設定、音庫或密鑰。
- 這個入口停用 Studio 檔案監看和開發用自動重載。演出中請保持兩套程式及素材不變。要換版本，請停止演出服務後再啟動和測試。
- 正常啟動還會核對 Studio Agent 回應和角色檔案、所選變聲服務的 16 kHz 協議和可載入角色、實際網頁及兩個狀態 API。綵排另讀回合成 WAV。啟動失敗會結束本次啟動的子服務，保留其他程式。
- 更新後用同一次建置的主投影及控台，開場前重新開啟舊視窗。兩端均會送出當次接手識別碼，上一位的交還指令遲到也不會中止下一段。舊版腳本省略識別碼仍相容，但沒有這項保護。遇到聲庫損毀或上次安裝中斷，請先讀[復原指引](audio-recovery.md)。
- `ready` 表示本機服務通過檢查。開場前仍須看管理台的音庫涵蓋率、缺失影片、稽核、角色首幀和主投影狀態，確認聲道、權限、實際場地延遲及備援操作。勿公開包含本機路徑的完整終端輸出。

## 自動驗證

在本機、無瀏覽器及無實體裝置下執行。第一組只需抽獎及建置環境，第二組另需完整 Studio、預設 LLVC 及本機示範音庫。測試僅建立和清理自己的合成暫存目錄，建置及 Vite 暫存按啟動器規則保留。

```powershell
node --test e2e/launcher.test.cjs
$previous = $env:RUN_LAUNCHER_SERVICES
$previousDemo = $env:RUN_LAUNCHER_DEMO
$env:RUN_LAUNCHER_DEMO = '1'
$env:RUN_LAUNCHER_SERVICES = '1'
try { node --test e2e/launcher.test.cjs }
finally {
    $env:RUN_LAUNCHER_SERVICES = $previous
    $env:RUN_LAUNCHER_DEMO = $previousDemo
}
```

完整測試覆蓋 PowerShell 參數、埠衝突、同一結果目錄互斥、錯誤角色檔案、只載入指定角色、四組啟動設定、關閉後釋放埠以及重啟保留相同一輪和中獎資料。

完成[二十句自動主持聲庫](automatic-host.md)後可加測 `-DemoAuto` 的預檢、載入、隔離及再次啟動。

~~~powershell
$previousAuto = $env:RUN_LAUNCHER_AUTO
$env:RUN_LAUNCHER_AUTO = '1'
try { node --test e2e/launcher.test.cjs }
finally { $env:RUN_LAUNCHER_AUTO = $previousAuto }
~~~

### 3B 瀏覽器及檔案覆測

`e2e/backup_video.py` 透過啟動器另起空白綵排場，模擬新版綵排室的「只練應急」，需要預先備妥兩套示範音庫、前端建置和 Playwright。測試在後台按 `Shift+8`，核對按鍵不自動播放，實際按全屏及角落按鈕，檢查三次音量峰值、預覽靜音、自然結束、暫停、繼續及中斷後的模式。瀏覽器的實體輸出保持靜音，場地音響另試。

~~~powershell
python -B -X utf8 e2e/backup_video.py --dist artifacts/e2e-static --out artifacts/practice-video-01
~~~

[練習片](../server/testing/fixtures/3B-practice.webm)由[獨立的程式動畫](../e2e/backup_card.html)和三聲合成音製作，沒有場地、真人或正式獎項素材。維護時可用 `python -B -X utf8 e2e/backup_card.py --check` 解碼驗證。用 `--out artifacts/backup-card-02` 取代 `--check` 可在新目錄另製一份。需要支援 VP8 和 Opus 的 FFmpeg、可用繁中字體及 Playwright。另製的影片不會自動匯入，若要更換附送片需核對新畫面及聲音、同步啟動器的檔案長度和 SHA-256。

單獨驗證 3B 啟動器可用以下命令。它會啟動隔離的本機抽獎服務，核對檔案、HTTP 分段讀取、待選、手動播放與停止的投影狀態、重啟及正式路徑隔離。畫面及提示音請按上面的步驟在投影上覆核。

```powershell
$previousVideo = $env:RUN_LAUNCHER_VIDEO
$env:RUN_LAUNCHER_VIDEO = '1'
try { node --test --test-name-pattern='3B' e2e/launcher.test.cjs }
finally { $env:RUN_LAUNCHER_VIDEO = $previousVideo }
```
