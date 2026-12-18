# A18　半小時連續綵排

同一個投影及後台由第一輪抽獎運作至收尾。第二位操作員中途加入，另開無聲預覽。綵排核對開獎次序、讀名次序、投影獨佔播音、插片和應急復原。所有視窗都在本機的獨立瀏覽器環境內，瀏覽器輸出已靜音，只使用預製對白及測試圖案鏡頭。

## 執行

在抽獎專案根目錄使用 PowerShell。先備妥 Python 3.12、Playwright、本機 Edge 或 Chromium、相鄰 Studio 專案 和 [示範粵語音庫](demo-speech.md)。每次執行都會建立全新臨時場次。程式會核對臨時場次標記、虛構名單規模及示範音檔摘要，再開始計時。

瀏覽器測試可使用獨立的 `artifacts\e2e-pw` 環境。

```powershell
# 離線單元測試
python -B e2e/dress_test.py

# 前端有改動時，另建綵排用前端
$dist = Join-Path (Get-Location) "artifacts/e2e-static"
npm.cmd --prefix product run build -- --output-path $dist

$run = Get-Date -Format "yyyyMMdd-HHmmss"
python -B e2e/rehearsal.py --suite dress --normal --seconds 1800 --out "artifacts/dress-$run"
```

`--seconds` 指整場最短時間。改為 `60` 可先核對主流程。即使已過一分鐘，程式仍會完成所有核心環節。長測到時也會等當前環節完成才收尾。啟動、核對音庫和關閉服務另計。省略 `--normal` 時會要求減少動態效果。

自訂前端建置目錄可加 `--dist` 指定路徑（預設 `artifacts/e2e-static`）。`e2e/rehearsal.py` 預設 `--inference cpu`，投影追蹤偵測用 CPU。改用 `--inference auto` 則沿用 Studio 優先使用 WebGL 的設定。

## 節目次序

| 環節 | 操作及核對 |
| --- | --- |
| 一個後台 | P3 一次抽十人，作廢一人，等補抽提示播完才補一位。核對新舊紀錄、獎品名額、揭曉及祝賀次序。B1 讀完一位，然後退出頒獎。 |
| 加入第二個後台 | 預覽按空白鍵須保持原有紀錄和輪次。第二個後台抽 P2，首個後台收起結果。由此起保持十一筆有效、一筆作廢及原有輪次，禁止意外開新一輪。 |
| 手動預載 | 在導播台按「預載追蹤模型」，檢查成功狀態及耗時。模式不變，投影及角色沒有新增鏡頭請求。 |
| 讀名 | A1 第一頁十人，第二頁兩人。核對每個名字的游標、唯一亮起的名牌及播音回報。 |
| 片段及追蹤 | 手動播放合照提示。依次開啟面部、上身、全身追蹤，返回手動模式。 |
| 無角色應急 | 播本機生成的有聲 WebM，預覽保持靜音。切到純聲音播放 B2 兩位，再切真人獨立主持展示 B1，確認系統停聲。純聲音備援為 440 Hz 測試音，此步只能核對聲路和名牌。 |
| 急停復原 | 播放歡迎詞期間由第二個後台按 `Shift+X` 急停。確認總增益後已靜音，首個後台按恢復後須仍然暫停。另行選擇女聲及播放倒數，證明可再次出聲。 |
| 餘下時間 | 循環五人、兩人、十加二人頒獎，輪換聲線、性格和情緒，穿插預製對白、鏡頭模式及插片。只重演頒獎和表演，保留原有抽獎結果。 |

## 判讀

先看輸出目錄的 `summary.json` 和 `dress.json`。完整時長綵排要同時有 `success=true`、`status="passed"` 及 `full30Minutes=true`。核對 `normalMotion` 和 `input` 是否符合本次安排。程式在每個環節前後更新 `dress.json`，遇到斷言失敗會保留目前環節及原因，並以失敗結束。若程序被外力中斷，`running` 只代表上次進度。

- `rounds` 應有三個不同輪次。`milestones` 記下每個環節累計時間、角色組合、後台數目、紀錄數目、輸出次序及限幅器輸入。`modes` 記下操作來源及切換時間。`coreSeconds` 是核心流程耗時，`elapsedSeconds` 包括後續循環。
- `output` 中的 `clip`、`name`、`panic` 分別代表一般對白、讀名、被急停止聲的對白。每段要有播放回報及總增益後訊號，聲路終止後才可開下一條。影片使用獨立播放器。
- `graph.peak` 在主持發聲時應為 1。核對每段的開始與結束回報，確認沒有重疊音源。

主投影按 `Shift+X` 時，即使伺服器延遲或失聯，本機亦會同步將 Web Audio 的播報及舞台音效增益歸零，自動靜音並暫停 `<video>`（`stageVideo`），立即隱藏 Live2D 飯糰及對白氣泡。後台按急停會即時停止該台的鏡頭預覽。影片急停時收到過期回覆及本機急停請求失敗的情況另由 `--suite video --normal` 驗證，見[操作卡](operator-card.md)。

另跑[五模式長測](soak-test.md)、`--suite lipsync` 及 `--suite safety`，分別檢查資源趨勢、口型和急停。實體投影及 PA 仍須在場地核對。

## 轉用實機綵排

用 `.\start-show.ps1 -Rehearsal -DemoVoices -EnableDevices` 開隔離場次，手動授權鏡頭。Xiaomi 13 Ultra 可透過[鏡頭橋接](audio-recovery.md)提供畫面。

單機 B1／B2／B3 交場前，按[年會互動控台及影音綵排操作卡](../interaction/docs/operator-interaction-runbook.md)練習「鎖定舞台鍵盤」，用 `npm --prefix interaction run drill:occlusion` 驗證遮擋及急停。
