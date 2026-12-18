# 飯糰主持綵排室

用 Edge 或 Chrome 直接開啟本機綵排室。新版入口是 `artifacts/rehearsal-room-03.html`。舊版六句仍在 `artifacts/rehearsal-room-02.html`。這張本機入口頁串連示範錄影、聲線與動作預覽、聽眾頁及隔離綵排指令。連結依賴原有的相對目錄，請保留整套本機私人素材，不要把 `artifacts` 放上公開網站。

## 新版先試三個位置

1. 看[投影示範](showcase.md)。有四個選片鍵時，可揀「即時變聲」聽兩次合成接咪，或對調女聲和男聲的開獎次序。揀片會停播，再按播放。另按「睇 10 句粵語 A/B 試演」，試聽女聲加碼的「嘩」和男聲補抽由失望轉為鼓勵的語氣。合照及補抽也可在[整句比較](expressive-comparison.md)分開聽兩種情緒的節奏版和全句版。
2. 選「聽同一句經兩款模型變聲」，比較[兩種變聲](meanvc-trial.md)及合成預製聲。接手預設用 LLVC（CPU，每批 26 ms／416 個樣本）。五人獨立盲聽另用 `listening-whole` 六句核心對白，不混合舊評審輪次。
3. 如果已有 `delivery-lab-02/index.html`，按「盲聽 22 組同稿演繹」。新增自動開獎、單人及多人祝賀、補抽和頒獎開場各兩把聲。女聲和男聲各有三組比較 VoxCPM2 和 CosyVoice 3，另有粵日雙語、英文長獎名、虛構部門及姓名三組比較原版和全句演繹。每組兩段都聽完才可睇稿及揭曉。這些合成試音未經核音，沒有評分或匯出，重開即清空進度。五席盲評要獨立進行，完成前請勿向評審展示比較頁。

十句版的動作盲測使用 `pose-panel-admin-01`。三個動作均由實際後台選取，沒有額外獎盃等辨識提示。建立入口前請按[姿勢盲測](pose-panel.md)的 `--require-controls` 步驟用同一輪九段片建頁。舊六句版保留原有的 `pose-panel-01`。

## 在同一部電腦練接手

「揀主持聲卡」可選節奏版、六句或十句。十句會加入 `-DemoWhole -DemoExtra`。新版同稿比較齊備時可選 [20 句全句](automatic-host.md)，指令會加 `-DemoAuto`，需另備 `demo-whole-v3`。選項只更新下方的 PowerShell 指令。要換啟動選項，請先完成或停止播報，按[啟動器指引](start-show.md)關閉舊場次，再開新綵排。

[啟動器](start-show.md)預設 `-Inference auto`，強制 CPU 用 `-Inference cpu`。兩款 GPU 引擎都要用 `auto`，Blackwell 先加 `-CheckOnly` 預熱 PTX JIT 快取（探針上限 90 秒）。

- `-VoiceEngine meanvc2-cuda` 每批 40 ms／640 個樣本，限後台無返聽模式（約 230 ms，勿開耳機返聽）。可設 `-MeanvcModels`、`-MeanvcAnchors`、`-MeanvcSteps`。
- `-VoiceEngine rvc-cuda` 必須用 `-Profiles` 指定以 SHA-256 鎖定模型的 JSON。`rvc-onnx-v1` 沿用預設 GPU ONNX 環境（`artifacts\mc-onnx`），`rvc-pth-v2` 才須以 `-VoicePython` 指定相應的 PyTorch CUDA 環境（如 `artifacts\voice-gpu-py312\Scripts\python.exe`）。

- **普通綵排**預設鎖住咪及鏡頭。加 `-EnableDevices` 開放裝置後，先戴耳機、關閉原咪直通及確認輸出。預載追蹤模型後，用 `Shift+1`、`Shift+2`、`Shift+3` 分別要求開鏡做面捕、上半身、全身。用 `Shift+M` 要求接咪。若用 `Shift+4` 切到無鏡頭變聲，已經直接要求接咪，毋須再按 M。等後台顯示「可以講嘢」才開口。
- 後台「現場變聲引導」依次按「授權並列出耳麥」→「套用並自檢」→「接手講嘢 (Shift+M)」。需要時才開「鏡頭監察 · 只限後台」，見[操作卡](operator-card.md)。
- 桌面缺 USB 咪或鏡頭時，可用 Xiaomi 13 Ultra 配 [start-xiaomi-bridge.ps1](../scripts/start-xiaomi-bridge.ps1)。先跑 `.\scripts\start-xiaomi-bridge.ps1 -CheckOnly`，要收音就加 `-WithMic`，通過後先靜音 PA、戴上密封式有線耳機，再移除 `-CheckOnly` 啟動。收音時在 Windows 音量混音程式（Volume Mixer）單獨將 `scrcpy 5.x` 輸出指定到 `CABLE Input`，VB-Cable 兩端均設 `48000 Hz, 24-bit`。只供桌測，演出當日用近講式有線耳麥，見[音訊復原](audio-recovery.md)。
- **新版十句入口的「只練應急」**會清除全句及裝置選項，指令加入 `-NoStudio -NoVoice -DemoVideo`。選 `Shift+7` 練 3A 備播，`Shift+8` 進入 3B 影片待選，再到後台手動選播 `3B-practice.webm`。核對六秒字卡、進度及輕聲提示音。用 `Shift+9` 練 3C 真人主持。這個選項不會自動開咪或開鏡。普通綵排和早期入口不會加入該短片。

製作入口時若已有 `voice-match-01/index.html` 和 `report-live-03/index.html`，會分別連到試音和[電腦比較](machine-report.md)。就算在同一台電腦測了兩次，前後結果也不能當作已驗另一台電腦。

## 六句版及共用操作

1. 先睇示範影片，按「睇 6 句粵語 A/B 試演」比較[原節奏及 AI 全句](demo-whole.md)。再試 70 組聲線配搭及 15 段動作。前往另一個素材頁時，入口頁會暫停示範影片。
2. 比較同一聲線嘅倒數、祝賀、加碼。整句演繹頁會將同稿版本打亂，先完整試聽再按抑揚頓挫、感情投入、粵語自然度和咬字清晰度評分。揭曉後會記錄曾顯示版本。切換場景會保留筆記，離開或重新整理前請匯出 JSON。重新開頁會開始新一輪，現有頁面不會匯入舊筆記。
3. 用[虛構核音表](demo-listening.md)檢查長獎名、混語及示範讀名。按「聽接咪前後三句」試[同聲線和跨聲線交接](whole-handoff.md)。先聽原音量，再按「角色補償連聽」，最後配平聽音色。按「比較原音同變聲」可逐句比較。示範頁用合成輸入，真人咪高峰、現場喇叭及觀眾感受要另外確認。
4. 進行[五人盲聽](listening.md)或[動作辨識](pose-panel.md)時，只給每位受測者對應的獨立席位頁。請勿把整個入口、版本對照表、其他人的筆記或票據交給受測者。
5. 需要排演流程時，先閱讀入口的隔離綵排指令和提示。勾選「試用 6 句 AI 全句演繹」會加入 `-DemoWhole`。試演和裝置選項只改變顯示的指令。預設不開咪和鏡頭，選擇只練備播、影片及真人主持會清除以上兩項。按複製後仍要由操作者在專案根目錄的 PowerShell 執行，入口本身不會啟動服務。

整句試聽的分數和筆記只供選材，不能代替聲庫核准或正式聽眾意見。

## 檢查或建立入口

已經有入口時可直接使用。要重建前，先準備齊本機頁面及示範素材。以下範例使用這一批的錄影資料夾 `run-clip6`。第一行只檢查連結，第二行另建新頁面，保留舊版。

```powershell
python -B -X utf8 scripts/rehearsal_room.py --showcase run-clip6 --check
python -B -X utf8 scripts/rehearsal_room.py --showcase run-clip6 --name rehearsal-room-six-copy.html
```

十句版另需[聲畫試演](demo-whole.md)、新版 70 組[聲線頁](voice-preview.md)、[五席全句盲聽](listening.md)及指定示範影片。若已重拍，請把 `run-whole3` 改成新批次。第一行只檢查。未有入口才執行第二行。

```powershell
python -B -X utf8 scripts/rehearsal_room.py --extra --showcase run-whole3 --check
python -B -X utf8 scripts/rehearsal_room.py --extra --showcase run-whole3
python -B -X utf8 e2e/room_browser.py --extra --page artifacts/rehearsal-room-03.html --out artifacts/room-check-ten-01
```

`--check` 會檢查目前可用的連結。若指定檔名已存在，也會比對入口內容。假如後來才補齊試音或電腦報告，舊入口仍可使用，檢查會提示有差異。要在原機看到新連結，可另存新檔，保留舊入口。

```powershell
python -B -X utf8 scripts/rehearsal_room.py --extra --showcase run-whole3 --name rehearsal-room-ten-copy.html
python -B -X utf8 e2e/room_browser.py --extra --page artifacts/rehearsal-room-ten-copy.html --out artifacts/room-check-ten-02
```

新版入口測試按實際清單播放「比較整句演繹」的十組試音，檢查揭曉及重開，零評分及零匯出。不會進入五人席位。有 22 組同稿頁時只核對其入口。若已有[核對過的三條短片](showcase.md#換角和即時變聲短片)，會逐一切換並檢查暫停、正確片源及正常解碼。要逐段檢查該頁的正常速度播放及標籤，請另行執行以下指令。

```powershell
python -B -X utf8 e2e/delivery_lab_browser.py --source artifacts/delivery-lab-02 --out artifacts/delivery-lab-check-02
```

缺檔時請先補齊清單所列的本機素材。連結存在只代表找到檔案，並不驗證有人聽過或已投票。

## 帶到另一部電腦試演

開啟 `artifacts/onigiri-preview-03.zip` 前先將整個檔案解壓縮。在新資料夾用 Edge 或 Chrome 開啟 `rehearsal-room-03.html`。這份私人試演可離線看影片、聽同稿演繹、試動作、做五席盲評及檢視原機的匿名報告。試演頁自行開啟，毋須安裝兩個專案，也不會啟動現場服務。只複製 HTML 會遺漏 420 份聲卡及十份 AI 全句的錄音。不要公開原檔、試演或聽眾回覆。

重新打包時，先備齊已測試的十句版、示範影片、試音及匿名電腦報告。打包程式由本機模板和指定的合成素材重新產生包內的 `rehearsal-room-03.html`，即使磁碟上沒有入口或仍保留舊入口也可操作。它只讀指定的檔案，核對每份聲卡的 SHA-256、原節奏 A 對照、十句版標記及壓縮檔內容。已有同名 ZIP 時請改用新檔名。程式不會掃描其他目錄、加入投票、原圖資料夾、模型權重、正式名單或活動狀態。

基本十句版連同試音和匿名報告有 23 個連結。若有 `delivery-lab-02/index.html`，程式另核對模板、合成標記、22 組配搭及 44 段內嵌錄音的摘要。該資料夾只收錄 `index.html`。把[接咪及兩段換角片](showcase.md#換角和即時變聲短片)備妥後再多三個連結。完整入口有 27 個連結。解壓後的 `SHA256SUMS.txt` 列出 459 個檔案的摘要，另加總表本身共 460 個檔案。

```powershell
python -B -X utf8 scripts/rehearsal_preview.py --showcase run-whole3 --out onigiri-preview-03.zip
```

**另一台電腦要實際開場**時仍需兩個專案、配對依賴、聲庫及設備。綵排室下方的 PowerShell 指令須在已安裝環境的抽獎專案根目錄執行。請先做[啟動器預檢](start-show.md)，另以[相同負載比較電腦](machine-report.md)，確定現場實體咪高峰、變聲、PA 及投影通過才用作演出。

## 附加開獎試音

完成[同一句開獎的七十種演繹](opening-readings.md)後，可以在建立綵排室及私人 ZIP 時分別加 `--opening opening-lab-01`。只加入選定批次的單一試聽頁，不會加入合成過程或改動現場聲庫。打包時會重算該批次，原始合成檔和本機音訊工具須備妥。基礎入口及舊版驗證無需此選項。

另可將新 ZIP 解壓到隔離目錄做離線覆測。請用製作時相同的 `--showcase` 和 `--opening` 選項。下例測試四段影片、430 份獨立音檔與內嵌比較頁，不開評審席位。若未加入開獎頁，省略最後兩個參數。

~~~powershell
python -B -X utf8 e2e/preview_archive.py --source artifacts/onigiri-preview-03.zip --out artifacts/preview-check-01 --showcase run-whole5 --opening opening-lab-01
~~~

## 離線端到端測試

需要已安裝的 Python 3.12、Playwright 和本機 Edge 或 Chromium。在專案根目錄執行，輸入頁須符合目前的綵排模板、這批的整句對照以及預設評審目錄。輸出指定 `artifacts` 下全新的 `room-check` 開頭目錄。

```powershell
python -B -X utf8 e2e/room_browser.py --page artifacts/rehearsal-room-02.html --out artifacts/room-check-01
```

- 瀏覽器使用全新臨時環境，保持原有內容安全政策，關閉網絡，影片靜音，整句試聽使用無聲輸出。禁止攝影機、咪高峰及剪貼簿操作。只核對畫面上的指令文字，不會執行。
- 核對本機目標檔案、頁內錨點、三種視窗寬度及離頁前的暫停。測試只打開入口和整句試聽頁。觀眾席位和其他連結只查檔案是否存在及非空，不讀取答案。
- 先中斷一次試播，檢查未播完不能評分。按同批合成量度清單逐段正常速度播放，核對音檔摘要、時長、揭示前後的版本和評分標記。全組需時取決於錄音數量及時長。
- 模擬筆記有 `TEST ONLY` 字樣，僅匯出到臨時目錄供重新讀取，結束後移除。測試會重新載入頁面檢查沒有留下評分。成功時輸出三種寬度各兩張截圖及 `result.json`，不保存分數、聽眾資料或音庫內容。Edge 匯出時可顯示內置下載面板。測試會逐項核對這個瀏覽器介面，只准保留一個內容分頁。
