# 飯糰接咪聲線對照

用同一對飯糰聲線聽「預製整句 → 接咪變聲 → 預製整句」。先聽交接一刻音量會否突然轉細，再配平聽咬字、音色及粵語語氣。所有咪輸入都係公開合成聲卡。工具沒有即場收音、真人身份認定、評分或正式音庫安裝功能。

要加入自己經變聲後的即興及同稿對答，請用[私人試咪台](host-audition.md)。它使用本頁鎖定的 `whole-handoff-02` 參照另開一輪五席盲聽。

## 製作試聽頁

在專案根目錄開啟 PowerShell，使用 64 位 Python 3.12。主程式跟[整句試音](expressive-comparison.md)使用 NumPy、SciPy、SoundFile 及 pyloudnorm，如已備妥便會優先載入 `artifacts/voice-tools/`。它自動啟動 `artifacts/mc-onnx/Scripts/python.exe` 執行本機 ONNX 推理。兩者之間只傳記憶體內的合成訊號及量測資料。運算逐段進行，限制為單執行緒。

~~~powershell
python -B -X utf8 server/scripts/whole_handoff.py --out artifacts/whole-handoff-02 --similarity
~~~

預先備妥以下本機檔案。工具不下載或改動模型，也不需要服務、咪高峰、相機或網絡。

- `artifacts/demo-whole-v1/`，含完整合成清單及隔離標記。只會打開六個已鎖定 SHA-256 的公開 WAV，男女各自的元氣 × 興奮倒數、祝賀及加碼。它會核對稿件、聲線、用途及實際檔案摘要。其他場次、重新合成或替換過的內容無法當作這批示範。
- `artifacts/llvc/KoeAI-LLVC-416.llvc.onnx`，使用與[即時變聲](live-voice-blocks.md)相同的已驗證 416 樣本圖。
- `--similarity` 額外使用已驗證的 `artifacts/meanvc2-pilot/speaker.onnx`。MeanVC2 部分只在 CPU 運行離線說話者編碼器，參見 [MeanVC2 試驗](meanvc-trial.md)。未備妥該模型時，省略此選項即可製作試聽及其他量測。

`--out` 預設為 `artifacts/whole-handoff-02`。每組輸入及目標角色各建一個 `live_voice.Stream`，同一段內每 416 個樣本延續上一次的狀態。`load_session(..., merge_state=True)` 與 `live_voice.py` 未指定自訂聲線檔的 LLVC 參考路徑一致。`metrics.json` 的 `llvc.graphSha256` 和 `llvc.mergedGraphSha256` 分別記錄原圖和合併狀態後的圖。`--similarity` 只加音色比較，十二段變聲仍用 LLVC。

請直接用 Edge 或 Chrome 打開 `artifacts/whole-handoff-02/review.html`。聲音已內嵌，毋須開伺服器。舊版 `01` 沒有角色補償按鈕，可以保留作對照。重跑請將 `02` 改成新編號。即使上次中途停止，已有的資料夾亦不會被覆寫。

## 即場變聲與離線對照

Blackwell（`sm_120`）請按[雙環境指引](voice-production.md#blackwell-雙環境與離線準備)重建 Python 3.12 環境，勿搬用 CUDA 12.4 的舊環境。

- `artifacts\mc-onnx` 二選一安裝 `server/scripts/requirements-voice.txt`（CPU）或 `server/scripts/requirements-voice-gpu.txt`（CUDA 12、cuDNN 9），分別鎖定 `onnxruntime` 或 `onnxruntime-gpu` 1.23.2。LLVC 參考圖用 CPU。即場 MeanVC2 及 ONNX 版 RVC 用 GPU 清單。
- `artifacts\voice-gpu-py312` 另裝 PyTorch 2.7+（CUDA 12.8，`cu128`），供離線合成、對齊或 PyTorch 版 RVC 使用。即場用 `rvc-pth-v2` 還要裝 GPU 清單及 RVC 執行程式，並用 `-VoicePython` 指定該環境。

啟動器預設 `-VoiceEngine llvc`。`-Inference` 只接受 `auto`（預設）或 `cpu`。選 `meanvc2-cuda` 或 `rvc-cuda` 須用 `auto`，後者須提供 `-Profiles`。MeanVC2 可指定 `-MeanvcModels`、`-MeanvcAnchors` 和 `-MeanvcSteps`（1 或 2，預設 2）。`-MeanvcAnchors` 與 `-Profiles` 互斥。

即場 MeanVC2 預設由 CPU 跑 int8 內容編碼器（1 至 4 條執行緒），CUDA 跑 flow 和聲碼器。模型核對長度和 SHA-256 後，直接用同一份位元組建立推理工作階段。引擎用 float64 核對音色向量範數，保留 float32 原值。離線 `--similarity` 另將向量轉成 float64，正規化後才計餘弦相似度。獨立量度工具 `server/scripts/meanvc_engine.py` 預設 `--provider cpu`，用 `--provider cuda` 才會預設混合推理。`--encoder-provider`（`cpu` 或 `cuda`）及 `--encoder-threads`（1 至 8）只供該工具調整。

靜音閘按每塊 640 個樣本（40 ms）限幅後的輸入，以 float64 計算 RMS。達 0.004 開閘，淡入 10 ms。低於 0.002 持續耗盡 320 ms 保持時間後，下一個低電平區塊開始淡出 80 ms。靜段仍推進模型狀態及檢查原咪直通。`Voice` 的 `gate_open_rms`、`gate_close_rms`、`gate_hold_ms`、`gate_attack_ms` 和 `gate_release_ms` 可調整上述設定，沒有相應的環境變數或命令列開關。

## 四次短聽

1. 選擇飯糰聲線與接咪對白。用「同一句接力」和「同聲線」按「原音量連聽」，再按「配平連聽」。留意「三、二、一」有冇扁平、擦音有冇糊、最後一個字有冇吞音。
2. 按「角色補償連聽」，只提高變聲片段。女聲飯糰加 4.0 dB，男聲飯糰加 4.5 dB，跟隨目標角色。舞台壓縮器會自動勾選。保持勾選，再按「原音量連聽」作公平對照。取消勾選時會停止補償並回到原音量。這個設定只供試聽，不會寫入音檔或更改演出控制台。
3. 選「比較兩種輸入」並按「角色補償連聽」。例如目標係女聲，就會聽到女聲預製、女聲輸入轉女聲、男聲輸入轉女聲、女聲預製。兩段接咪都使用相同的女聲補償。按下播放列內一格，單獨重聽該段，沿用最近選擇的音量模式。
4. 用「跨場景接力」把接咪對白放在另外兩句之間。勾選「套用舞台壓縮器」再比較一次。切換選項會停聲，亦可按「停止」或 Esc。

每段相隔 180 ms，方便聽清楚交界。這個間隔不模擬現場接咪等待時間。如果配平後仍聽到換人，應優先檢查聲線、字音及語氣。沒有咪高峰、房間及 PA 的實測前，切勿單靠合成輸入推斷現場需要加幾多增益。

## 用後台校準接咪音量

用[隔離綵排](start-show.md)加 `-EnableDevices`。先將耳機或音響的原咪直通關掉，保留主投影唯一輸出。後台展開「咪高峰、鏡頭與演出監測」，列出裝置、選擇已接駁電腦的咪和聲音輸出，按「套用裝置」。先播同一角色的固定稿，再用自己當日的站位和語氣試講。自檢只測裝置和服務能否連接。

- 「接咪音量調整」預設 0 dB，範圍 −6 至 +6 dB，每格 0.5 dB。收好尾音，按 Shift + B 交回。停聲後再調數值，按「套用接咪音量」，確認兩個後台都見到目前聲線與相同 dB 值。下一次接咪才生效。如果投影仍顯示舊值，請先核對裝置及操作台同步。
- 只會改變該聲線經變聲後送到舞台壓縮器的訊號。姓名、全句、影片、備援及其他聲線不變。當前角色與下一個待切換角色不同時，校準以實際上場的聲線為準。兩台同時送出不同數值時，投影只接受該次設定版本的第一個有效請求。
- 上次校準只留在目前主投影。換咪、輸出、預設音訊裝置或重載後要再試。遇上失聯或急停，先核對後台再接手。聲線或增益改動不會自動開咪。
- 原試聽批次的 12 段變聲比同稿預製聲細約 3.3 至 6.7 LU。這是選取比較點的依據。跨聲線轉換有時仍保留輸入者的音色，請先配平試聽，再做真人盲測。增益不能解決錯音或音色不一致。

用以下指令檢查真實網頁、兩個控制台、變聲服務及虛擬裝置。須有[配對環境](e2e-matrix.md)和已核對的公開試音。輸出目錄須未存在。

~~~powershell
python -B -X utf8 e2e/voice_trim.py --dist artifacts/e2e-static --out artifacts/trim-01
~~~

這個測試分四次接咪，驗證未套用、女 +4、男 +4.5 及恢復 0 dB，讀取音訊處理器實際參數和主聲道訊號，另驗換裝置、主投影重載、急停及過期要求。查看 `summary.json` 中的 `metrics.voiceTrim`。退出碼 3 代表緩衝須覆核。實體聲壓、耳返、咪距和觀眾反應另驗。

## 讀量測結果

`metrics.json` 保留六句來源摘要、版本、聲線參考、模型摘要、配平值及逐段數據。`wet16/` 內有十二段 16 kHz LLVC 原始輸出，`stage48/` 內有十八段 48 kHz 單聲道浮點 WAV，供核對預製及接咪訊號。配平及角色補償各自只在播放時生效，兩者不會疊加。

| 量度 | 用法及限制 |
| --- | --- |
| 原音量 | 變聲採用既有 `live_voice.Stream`，每次接手重設狀態，保留音高、等化、內置女聲 +0.9 dB／男聲 +3.3 dB 及原有峰值限制。沒有額外補償或咪原聲混入。 |
| 角色補償 | `compensation.targetsDb` 列出各角色的固定試聽增益。每段的 `fixedGainDb` 記錄額外增益，預製為 0。`fixedDeltaLu` 和 `fixedPeakDb` 顯示增益後、壓縮前的預期響度差及峰值。舞台壓縮後的實際聽感仍要覆聽。 |
| 舞台路徑 | 24 kHz 預製檔用多相濾波近似瀏覽器解碼至 48 kHz。模擬咪沿用 `voiceWorklet.js` 的 48 kHz 路徑，以 72 抽頭窗化 sinc FIR 降至 16 kHz，變聲後用三相 FIR（每相 24 抽頭）升回 48 kHz，截止頻率均為 6.8 kHz。兩路主增益均為 1。可選 Web Audio 壓縮器沿用 `mcAudio.js` 的 −6 dB 門檻、3 dB 轉折、14 比 1、2 ms 起動及 120 ms 釋放。未模擬硬件、消噪、網路排程及緩衝。 |
| LUFS 及 dBTP | 整段綜合響度、四倍超取樣估算真峰值，均取自舞台壓縮前。接咪落差以目標角色同句預製為零點。絕對值超過 1 LU 會提示覆聽。配平時共用 −23 LUFS 目標，若有任何一段可能超過 −1.5 dBTP，則所有片段一起調低目標。 |
| 基頻與時序 | 以 10 ms 步距估算有聲段基頻，列出第 10、50、90 百分位及其跨度。起音按連續兩格 5 ms RMS 超過 −42 dBFS 估算，跟各自合成輸入對照。LLVC 處理時間量度每次 416 樣本呼叫的 P50、P95 及最大值，包括末端補零保留尾音。基頻估算可能遇到倍頻誤差，不能直接判定字調、感情或真人延遲。 |
| 聲線參考 | 同聲線三句各自取 `anchorSha256`，沒有指定參考時取 `sourceSha256`。檢查是否共用同一摘要、參考句是否在這批之中、兩聲線有否重疊。若不一致，頁面會指出。這是來源紀錄檢查，不能證明聽感。 |
| 音色相似度 | 每段對照兩把預製聲各自其餘兩句的平均餘弦相似度，排除同稿。差值為目標減另一角色，配合預製基準及盲聽解讀。只輸出合成樣本的分數，不保存特徵向量，不設身份或通過門檻。 |

只想檢查程式邏輯，可執行 `python -B -X utf8 server/scripts/test_whole_handoff.py -v`。測試需要 NumPy，使用虛構清單及數字，毋須模型、瀏覽器或現場裝置。

## 離線瀏覽器驗證

已有完整輸出及本機 Playwright、Edge 或 Chromium 時，可驗證實際頁面。請預留約三至五分鐘。

~~~powershell
python -B -X utf8 e2e/whole_handoff_browser.py --page artifacts/whole-handoff-02/review.html --out artifacts/handoff-check-02
~~~

可換用同款 `whole-handoff-XX` 的另一批輸出。頁面須與當前模板相符，請保留同目錄的 `metrics.json`、`stage48/` 和 `wet16/`。每次驗證請用新的 `handoff-check-XX` 目錄，通過後查看三個視窗尺寸的截圖及 `result.json`。

測試會核對三十個 WAV 的摘要、頁面內嵌內容、接力排程、音量標示、舞台壓縮器設定及打斷後取消排程。瀏覽器禁用網絡及收音，透過靜音輸出核對十八個不同片段實際解碼後的播放訊號。預期完成 46 段播放，當中 10 段使用角色補償模式，另測 4 次中斷。驗證包括兩種合成咪輸入沿用同一目標增益，以及預製片段保持原音量。這個檢查不會重新跑模型或重算整段聲學指標，也無法判斷喇叭、真人接咪效果或聽眾感受。
