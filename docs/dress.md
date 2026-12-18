# A18　半小時連續綵排

同一個投影及後台由第一輪抽獎運作至收尾。第二位操作員中途加入，另開無聲預覽。綵排核對開獎次序、讀名交接、投影獨佔播音、插片和應急復原。所有視窗都在本機的獨立瀏覽器環境內，瀏覽器輸出已靜音，只使用虛擬咪及測試圖案鏡頭。

## 執行

在抽獎專案根目錄使用 PowerShell。先備妥 Python 3.12、Playwright、本機 Edge 或 Chromium、相鄰 Studio 專案、[本機變聲器](live-voice-blocks.md) 和 [示範粵語音庫](demo-speech.md)。每次執行都會建立全新臨時場次。程式會核對臨時場次標記、虛構名單規模及示範音檔摘要，再開始計時。

可用獨立的 `artifacts\e2e-pw` 跑 Playwright 配 Windows 內置 Edge。即時變聲環境 `artifacts\mc-onnx` 維持鎖定（ONNX Runtime，無 PyTorch），Blackwell 離線 TTS 及對齊另用 `artifacts\voice-gpu-py312`（PyTorch `cu128`），見[Windows 本機演出啟動](start-show.md)。

```powershell
# 離線單元測試
python -B e2e/dress_test.py

# 前端有改動時，另建綵排用前端
$dist = Join-Path (Get-Location) "artifacts/e2e-static"
npm.cmd --prefix product run build -- --output-path $dist

# 使用本機已有的公開合成粵語句作虛擬咪輸入
$mic = "artifacts/voice-pilot-v1/matched/54d9c25034d071977bb400092a611b25ad84f0c517a4748acf5a52a4c6348e9d.wav"
$run = Get-Date -Format "yyyyMMdd-HHmmss"
python -B e2e/rehearsal.py --suite dress --normal --seconds 1800 --mic-wav $mic --out "artifacts/dress-$run"
```

`--seconds` 指整場最短時間。改為 `60` 可先核對主流程。即使已過一分鐘，程式仍會完成所有核心環節。長測到時也會等當前環節完成才收尾。啟動、核對音庫和關閉服務另計。省略 `--mic-wav` 時瀏覽器會送入測試音，不能代表粵語變聲表現。省略 `--normal` 時會要求減少動態效果。

自訂前端建置目錄可加 `--dist` 指定路徑（預設 `artifacts/e2e-static`）。`e2e/rehearsal.py` 預設 `--inference cpu`，投影追蹤偵測用 CPU。改用 `--inference auto` 則沿用 Studio 優先使用 WebGL 的設定。

## 節目次序

| 環節 | 操作及核對 |
| --- | --- |
| 一個後台 | P3 一次抽十人，作廢一人，等補抽提示播完才補一位。核對新舊紀錄、獎品名額、揭曉及祝賀次序。B1 讀完一位，然後退出頒獎。 |
| 加入第二個後台 | 預覽按空白鍵須保持原有紀錄和輪次。第二個後台抽 P2，首個後台收起結果。由此起保持十一筆有效、一筆作廢及原有輪次，禁止意外開新一輪。 |
| 手動預載 | 在導播台按「預載追蹤模型」，檢查成功狀態及耗時。模式不變，投影及角色沒有新增咪或鏡頭請求。再試咪。 |
| 讀名及交接 | A1 第一頁十人。第三個名字播放期間由第二個後台要求接手，等讀完才轉即時變聲。首個後台交回後由第四人接續。第二個後台翻頁，再讀兩人。每次讀名核對游標位置及唯一亮起的名牌。 |
| 片段及即時演出 | 按掣播放合照提示。先以即時變聲配自動動作，再依次開面部、上身、全身模式，共用同一條合成影像串流。交回後咪及鏡頭須已釋放。 |
| 無角色應急 | 播本機生成的有聲 WebM，預覽保持靜音。切到純聲音播放 B2 兩位，再切真人獨立主持展示 B1，確認系統拒絕接通變聲。純聲音備援為 440 Hz 測試音，此步只能核對聲路和名牌。 |
| 急停復原 | 播放歡迎詞期間由第二個後台按 `Shift+X` 急停。確認總增益後已靜音，首個後台按恢復後須仍然暫停。另行選擇女聲及播放倒數，證明可再次出聲。 |
| 餘下時間 | 循環五人、兩人、十加二人頒獎，輪換聲線、性格和情緒，穿插預製對白、變聲、鏡頭模式及插片。只重演頒獎和表演，保留原有抽獎結果。 |

## 專測即時變聲中途開鏡

固定模式的 300 秒長測會在模式就緒後取樣。另用下面一項測試捕捉變聲已在播放時，第一次開啟追蹤及連續換模式的過程。

```powershell
python -B -X utf8 e2e/live_switch.py --dist artifacts/e2e-static --out artifacts/mic-switch-01 --starts 3 --rounds 2
python -B -X utf8 e2e/live_switch.py --dist artifacts/e2e-static --out artifacts/mic-switch-02 --starts 3 --rounds 2 --preload
python -B -X utf8 e2e/live_switch.py --dist artifacts/e2e-static --out artifacts/mic-switch-03 --starts 3 --rounds 2 --first-frame
```

每次新開瀏覽器、配對 Studio、虛構場次及本機變聲服務。第一組直接開咪，第二組先在導播台手動預載追蹤模型，驗證預載不開裝置、不改模式，並記錄耗時。每輪先由一個控制台選角色和試咪，再由另一個控制台依次選即時變聲、面捕、上半身、全身及手動聲卡。第三組會在試咪前手動開一次檔案鏡頭，等偵測工作實際開始再關鏡。每次兩輪用不同聲線，下一次重開由另一把聲先試。輸入只採用本機可核對摘要的公開試音 WAV 及活動圖案，不使用實體咪或鏡頭。核對同一視訊串流、同一路變聲輸出、裝置關閉及靜音預覽。設定 `--starts` 可重複冷啟，`--rounds` 控制每次啟動內的試驗輪數。

三組均可加 `--trace-converter`。測試啟動器以同一個本機模型執行實際變聲，另把第一段、約每秒一次、超過一段時間的運算及最後一次統計寫入各次啟動的 `vc.log`。內容只有串流和片段次序、時間及耗時，沒有音訊。`result.json` 中的 `converter.maxMs` 是單次轉換最長耗時，`overBlock` 列出耗時達 26 毫秒的段落。它們不包括收音、瀏覽器往返或播放，可跟同一輪的空隙、丟段及最慢往返對照。啟用追蹤會有額外開銷。場地不必啟用。

打開 `result.json`，將每段的 `timeline` 與 `telemetry` 放在同一個毫秒時鐘比較，查看甚麼時候出現 `glitches`、`maxGapMs`、`queueDrops` 或較長的 `peakMs`。退碼 3 代表至少一段變聲緩衝需覆核。請保留原始結果，分開判斷固定模式及切換過程的流暢度。

- `telemetry` 的 `peakMs` 從背景執行緒送出前計至收到回覆。`worklet` 的 `maxTripMs` 用音訊時鐘量度區塊往返，亦包括兩端排程。兩項均未計實體咪及喇叭。可將 `cameraEvents`、`firstTrackingMs`、`dispatchedAt` 與 `lastGapStartMs` 對照，還原事發先後。這些時間是同一部電腦估算的毫秒時刻。
- 每段需有同一 `sessionId` 的首播和末次統計。首段遲到 `startupLateMs`、播出後總缺樣 `totalGapMs`、佇列丟失和瀏覽器回報輸出補幀均列覆核。瀏覽器沒有提供輸出補幀統計時會明示 `unsupported`。所有等待最後報告的操作只在測試進行，不延遲停聲。

## 判讀

先看輸出目錄的 `summary.json` 和 `dress.json`。完整時長綵排要同時有 `success=true`、`status="passed"` 及 `full30Minutes=true`。核對 `normalMotion` 和 `input` 是否符合本次安排。程式在每個環節前後更新 `dress.json`，遇到斷言失敗會保留目前環節及原因，並以失敗結束。若程序被外力中斷，`running` 只代表上次進度。

- `rounds` 應有三個不同輪次。`milestones` 記下每個環節累計時間、角色組合、後台數目、紀錄數目、輸出次序及限幅器輸入。`modes` 記下操作來源及切換時間。`coreSeconds` 是核心流程耗時，`elapsedSeconds` 包括後續循環。
- `output` 中的 `clip`、`name`、`live`、`panic` 分別代表一般對白、讀名、即時變聲、被急停止聲的對白。每段要有播放回報及總增益後訊號，聲路終止後才可開下一條。影片使用獨立播放器。
- `graph.peak` 在主持發聲時應為 1。變聲段落會保留每次緩衝回報。若 `maxReportedGlitches` 非零、有回傳佇列丟段、錄得空隙或缺少變聲回報，綵排會跑完，`status` 標為 `review`。`null` 代表未有該項回報，純檔案播報不要求有變聲回報。另可查看 `stage-events.json`、各後台事件、`browser.log` 和失敗截圖。

主投影按 `Shift+X` 時，即使伺服器延遲或失聯，本機亦會同步將 Web Audio 的播報、即時變聲及舞台音效三路增益歸零，自動靜音並暫停 `<video>`（`stageVideo`），立即隱藏 Live2D 飯糰及對白氣泡。後台按急停會即時停止該台的鏡頭預覽。影片急停時收到過期回覆及本機急停請求失敗的情況另由 `--suite video --normal` 驗證，見[操作卡](operator-card.md)。

要追查流暢度及資源趨勢，可跑[六模式長測](soak-test.md)。同一個綵排入口另有 `--suite latency` 量度虛擬輸入延遲、`--suite lipsync` 核對口型時差、`--suite safety` 重複量度急停。這些軟件結果仍需配合真人動作、粵語聽感、現場咪及喇叭、實體投影和操作人員的場地驗收。

## 轉用實機綵排

用 `.\start-show.ps1 -Rehearsal -DemoVoices -EnableDevices` 開隔離場次。Blackwell 可加 `-Inference auto`，後台無返聽變聲可再加 `-VoiceEngine meanvc2-cuda`。先用相同選項加 `-CheckOnly` 預熱 PTX JIT 快取，冷啟動 GPU 探針最多等 90 秒。

桌面缺 USB 咪或鏡頭時，可用 Xiaomi 13 Ultra 配 [start-xiaomi-bridge.ps1](../scripts/start-xiaomi-bridge.ps1)。先跑 `.\scripts\start-xiaomi-bridge.ps1 -CheckOnly`，要收音就加 `-WithMic`，通過後先靜音 PA、戴上密封式有線耳機，再移除 `-CheckOnly` 啟動。收音時在 Windows 音量混音程式（Volume Mixer）單獨將 `scrcpy 5.x` 輸出指定到 `CABLE Input`，VB-Cable 兩端均設 `48000 Hz, 24-bit`。只供桌測，演出當日用近講式有線耳麥，見[音訊復原](audio-recovery.md)。

單機 B1／B2／B3 交場前，按[年會互動控台及影音綵排操作卡](../interaction/docs/operator-interaction-runbook.md)練習「鎖定舞台鍵盤」，用 `npm --prefix interaction run drill:occlusion` 驗證遮擋及急停。
