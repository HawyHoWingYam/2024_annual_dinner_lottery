# 角色音色轉換的本機試驗

即時主持預設用[本機 LLVC](live-voice-blocks.md)，亦可用 `.\start-show.ps1 -VoiceEngine meanvc2-cuda -Inference auto` 選用 MeanVC2。這個試驗的目的是找出同一個全 AI 角色的預製音色，能否用於連續變聲，而不用事先錄製真人樣本。

## 試聽內容

- 以[整句試音](expressive-pilot.md)產生兩條不同聲線、各 2 至 12 秒的未指定參考聲音樣本。首次編碼只接受指定工具生成、有完整紀錄及相同聲線代號的原始檔。
- 從本機六句公開測試稿中選取輸入，按 SHA-256 確認來源。每條輸入分別轉成女、男兩個目標音色，輸出 WAV、統計及模型版本。音檔不會存入演出聲庫。
- 每 40 毫秒接收 640 個單聲道樣本，輸入輸出均為 16 kHz。測試使用兩條相差 40 毫秒的內容編碼歷史，按次序接續音色及聲碼器狀態，並在輸出交界做短交疊。`--single-lane` 可另外量度減少內容編碼次數後的速度和起音差異。
- 沒有現場咪、真人即興、觀眾評分或 PA。不能由這裡確認兩條演出路徑聽起來像同一人。

## 來源及準備

參閱 [ASLP-lab 的模型介紹](https://huggingface.co/ASLP-lab/MeanVC2)、[原作者實作](https://github.com/ASLP-lab/MeanVC2)及 [ONNX 移植的指定版本](https://huggingface.co/moonbox-dev/MeanVC2-ONNX/tree/efb0d9bcca3c96511e7a120d2f0f10d73d479610)。本機工具不會下載或重新發佈模型。試用前逐項核對來源條款、署名及衍生使用要求，包括獨立的說話人編碼器。保留原授權及說明檔。

在 `artifacts/meanvc2-pilot/` 準備 `content_80ms.onnx`、`speaker.onnx`、`dit_40ms.onnx`、`vocoder.onnx`。檔案大小及 SHA-256 以 [meanvc_engine.py 的 PINS](../server/scripts/meanvc_engine.py) 為準。使用下列 Python 3.12 環境，備妥 NumPy、SoundFile 及 ONNX Runtime。開始前先關閉本機演出及其他高負載程式。

~~~powershell
$python = "artifacts/mc-onnx/Scripts/python.exe"
$tool = "server/scripts/meanvc_trial.py"
& $python -B -X utf8 -m unittest discover -s server/scripts -p 'test_meanvc*.py'
& $python -B -X utf8 $tool --female artifacts/expressive-pilot/FEMALE_TAKE --male artifacts/expressive-pilot/MALE_TAKE --scene countdown --out artifacts/mc-two-01
& $python -B -X utf8 $tool --prepared artifacts/mc-two-01 --scene countdown --steps 1 --threads 3 --out artifacts/mc-two-02
~~~

用實際試音資料夾名稱替換 `FEMALE_TAKE`、`MALE_TAKE`。每次輸出目錄要換新名稱。省略 `--scene` 會跑完整三種場景。原始聲音、音色向量及報告均留在本機。`--prepared` 會核對兩個向量及設定檔，毋須再跑說話人編碼器。只可使用自己由前一步產生的資料。

## 2026-12-18 更新（19d4f76）

即時變聲用 64 位元 Python 3.12（`artifacts\mc-onnx`）。CPU 用 `server/scripts/requirements-voice.txt`（`onnxruntime==1.23.2`），CUDA 用 `server/scripts/requirements-voice-gpu.txt`（`onnxruntime-gpu==1.23.2`），同一環境只選一份。RTX 5060 Ti（Blackwell `sm_120`）的 GPU 合成和 CTC 對齊另用 `artifacts\voice-gpu-py312` 的 PyTorch 2.7+ `cu128`，詳見[聲音製作](voice-production.md)。啟動器的 CUDA 推理探測預留 90 秒，供首次 PTX JIT 編譯。

### 即時變聲和離線試驗

- [meanvc_engine.py](../server/scripts/meanvc_engine.py) 在 `provider == "cuda"` 時預設混合運算。CPU 用 `min(4, max(1, os.cpu_count() or 4))` 條執行緒跑 `artifacts/meanvc2-pilot/content_80ms.onnx`，CUDA 跑流模型 `dit_40ms.onnx` 和聲碼器 `vocoder.onnx`。只有引擎量度指令可用 `--encoder-provider` 和 `--encoder-threads`，`live_voice.py` 及 `meanvc_trial.py` 均不接受。
- `live_voice.py` 的 `--meanvc-steps` 可選 1 或 2，預設 2。`/health` 會提示咪到 PA 的估計延遲約 230 ms，限後台無返聽使用。獨立試驗 `meanvc_trial.py` 和引擎量度 `meanvc_engine.py` 的 `--steps` 可選 1、2 或 3，均預設 2。下文同稿比較另用 `meanvc_compare.py` 的預設值。
- 靜音閘按 RMS 分開開關門檻，開啟為 0.004，關閉為 0.002，保持 320 ms，起音 10 ms，釋放 80 ms。ONNX Runtime 直接載入已核對 SHA-256 的同一批位元組，避免核對後重新讀檔時被替換。`timbre()` 用 `float64` 計算音色向量範數，只接受 `[1e-6, 1e4]`。

先用上文已準備的兩把聲試倒數。第二行試驗完成後，最後一行可獨立量度引擎。

~~~powershell
$python = "artifacts/mc-onnx/Scripts/python.exe"
& $python -B -X utf8 server/scripts/meanvc_trial.py --provider cuda --prepared artifacts/mc-two-01 --scene countdown --out artifacts/mc-two-cuda-01
& $python -B -X utf8 server/scripts/meanvc_engine.py --provider cuda --steps 2 --blocks 80
~~~

### RTX 5060 Ti 16GB 混合運算

下表沿用稽核時提供的工作站數據，原始報告尚未隨庫保存。以 220 Hz 合成訊號、每段 40 ms、雙路內容歷史（`dual=True`）暖機 6 段後量度 80 段。只計引擎處理時間，實際咪到 PA 延遲須另行量度。「—」表示未提供。

| 主機負載 | 步數 | 平均 | P95 | 超出 40 ms | 顯示記憶體增量 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 閒置 | 2 | 14.03 ms | 14.83 ms | 0/80 | +190 MiB |
| 閒置 | 1 | 8.94 ms | 9.39 ms | 0/80 | +190 MiB |
| 同時有其他工作 | 2 | 19.60 ms | 29.58 ms | — | — |
| 同時有其他工作 | 1 | 10.84 ms | 13.26 ms | — | — |

## Intel 綵排機結果

2026-12-14，在 i7-1355U、16 GB 以兩種合成輸入、兩種合成目標聲線測試倒數。下表範圍涵蓋四種配對，每組量度 135 或 148 段。起音以能量包絡估算，與每段實際耗時分開計算。

| 運算設定 | 每 40 ms 平均處理時間 | 分段 P95 | 處理時間 ÷ 輸入時長 |
| --- | --- | --- | --- |
| 1 執行緒，2 步 | 103.7–105.5 ms | 129.1–149.5 ms | 2.59–2.64 |
| 3 執行緒，1 步 | 59.7–69.0 ms | 72.2–96.7 ms | 1.49–1.72 |

在較快一組，處理一秒聲音仍需超過一秒。連續對話會逐步積壓，即使音檔本身聽得到也不適合在這部機上即時主持。`trial.json` 的 `onsetDeltaMs` 只反映已產生音訊相對原波形的起音位移。實際咪到喇叭還要計入取樣、推理排程、輸出緩衝和音響設備，詳見[雙軌量度方式](pa-latency.md)。

## 用同一批粵語對白比較兩個變聲模型

用 [meanvc_compare.py](../server/scripts/meanvc_compare.py) 同時準備兩種輸入、兩把目標聲線和三句對白。測試只讀[六句合成音庫](demo-whole.md)內已鎖定的音檔。每一個選擇都可以順序聽預製聲、LLVC 和 MeanVC2，同時提供模擬咪高峰的原輸入。請先聽咬字、語氣及音色是否一致，再看技術數字。

1. 先在「飯糰聲線」選女聲，「試聽對白」選加碼，保留「另一把合成聲」。按「依次聽三段」。聽「嘩」有沒有保留驚喜，以及「喺邊度呀」的邀請語氣。
2. 換成男聲重聽。比較另一把聲輸入和同一把聲輸入，留意尾音、擦音和角色連貫性。按「試聽輸入」只會播已知的合成聲音。按 Esc、切換選項或離開頁面都會停止播放。
3. 聽倒數時留意三拍及最後的「開獎」，祝賀則留意笑意和每個字的清晰度。真人主持聲線、場地音響和實際咪高峰需要另作[五人聽感驗收](listening.md)及[雙軌量度](pa-latency.md)。

先備妥上文的 MeanVC2 及編碼器、[本機 LLVC](live-voice-blocks.md) 的 416 點執行副本、[全句示範聲庫](demo-whole.md)和[量度環境](whole-handoff.md)。由主專案根目錄執行。製作時關閉演出及其他量度，每次選用新的輸出目錄。文件不會覆寫既有試聽結果。

~~~powershell
python -B -X utf8 server/scripts/meanvc_compare.py --out artifacts/voice-match-01
python -B -X utf8 e2e/voice_match_browser.py --source artifacts/voice-match-01 --out artifacts/voice-match-check-01
~~~

`index.html` 已內嵌所有聲音，可直接離線試聽。`metrics.json` 保留來源及運算統計，`audio/` 是同一批配平後的 WAV。試聽頁不會開咪、連線、記錄選擇或更改演出配置。瀏覽器測試會核對每段檔案摘要、單聲道及取樣率，12 種搭配共播 42 段，其中 30 段不同。另試中途打斷、連播空檔取消和三種畫面寬度。

### 量度範圍

- 兩個模型接收相同的合成輸入，先從 24 kHz 轉到舞台的 48 kHz，再按實際收音程式每三點平均成 16 kHz。預製參考也用相同頻寬。每段換新狀態，按正常區塊長度補齊及保留尾音。兩個模型均先用獨立狀態熱身，報告按實際語音區段計算，排除補出的尾段靜音。
- LLVC 用舞台的內建參考聲線及合併狀態圖。MeanVC2 預設 `--threads 3 --steps 1`，兩條內容歷史。從同批女聲祝賀及男聲倒數的實際播放音檔取音色參考。程式同時核對這兩段的原始來源及其餘四句引用關係。音色向量只存在記憶體，沒有輸出至試聽頁。
- 一併把 30 段配平至相同響度，在輸出 16 kHz、16-bit PCM 後再量一次。容許每段與目標相差少於 0.1 LU，估計真峰值不得高於 −1.4 dBTP。為比較音色，不加角色音量補償和壓縮器。實際接咪音量另看[交接試音](whole-handoff.md)。
- `blockMs` 是每段輸入所佔時間。`p95Ms` 及 `rtf` 分別為逐段運算第 95 百分位及運算總耗時除以輸入段總時長。`maxLagMs` 為按固定間距逐段到達、單次序處理時估算的最大積壓時間。沒有加上咪高峰、瀏覽器、網絡排程或音響延遲。模型在另一台電腦的表現需重新量度。
- 音色差值以目標角色其餘兩句及另一角色相同兩句分別計算平均餘弦相似度，再取差值。同一句的兩把聲都不計入對照。評估與 MeanVC2 使用相同的說話人編碼器，存在偏向，亦可能受音高及語調影響。這個數字只適合協助挑選要聽的片段，不能代替人耳及真人交接測試。

### 同稿完整一輪的實測

2026-12-14 在同一台 i7-1355U、16 GB 上，`voice-match-01` 跑完 12 個輸入與目標配對。表內 P95 範圍按每個配對獨立計算。對照頁 30 個 WAV 配平至 −23 LUFS，瀏覽器實播 42 段，另驗四次中斷。

| 變聲器 | 區塊長度 | 超過時限 / 區塊數 | 每配對 P95 | 處理時間 ÷ 輸入時長 | 最大積壓 | 波形起音差 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| LLVC | 26 ms | 3 / 1,924 | 13.59–18.69 ms | 0.434–0.525 | 28.81 ms | 15–40 ms |
| MeanVC2 | 40 ms | 1,248 / 1,248 | 122.13–165.40 ms | 2.745–3.180 | 6,316–10,339 ms | 95–130 ms |

LLVC 有一次加碼配對出現三段超時，到結尾已追上。跨聲線的六組中，五組與另一角色的編碼相似度更高，應優先覆聽。男聲在不同聲線輸入時聽到機械感。MeanVC2 的跨聲線編碼指標較好，但在這次負載下不能即時接話。上方只測倒數的較快一輪也沒有達到即時運算。保留兩次結果，未改現場路由或放寬目標。

真人測試請使用[私人試咪台](host-audition.md)及會場雙軌錄音。若更換演出機，保留相同模型、輸入、運算設定和完整負載重跑，再用[電腦比較頁](machine-report.md)對照整機表現。[Beatrice](https://prj-beatrice.com/) 是另一條需要相容音訊宿主的路線，[VCClient 說明](https://github.com/w-okada/voice-changer/blob/master/docs_i18n/README_en.md)另列支援的模型及環境。這一輪沒有安裝或量度兩者。Beatrice 的外掛需要音訊宿主，直接整合推理程式庫要另向項目方查詢。使用前先核對[官方模型條款](https://prj-beatrice.com/2.0.0-rc.0-official-model-1-terms.html)和所選聲線的使用條件。若另接外部變聲宿主，必須確認後台急停可以切斷該音路，現場喇叭不會同時收到原咪、外掛及主投影。

### 變聲的機械感與齒音處理

用相同的 LLVC 轉換結果，另比較正常的動態分頻及固定分頻。兩路保留相同的模型、音高、延遲和共振峰處理，只改變高頻能量觸發的混合幅度。以下測試使用合成倒數、祝賀及加碼，再加入未參與原比較的領獎提示和作廢補抽。每句兩個輸入各轉兩個目標聲線，共 20 段。所有數字取自 16 kHz、音量補償及壓縮之前，沒有現場收音。

~~~powershell
python -B -X utf8 server/scripts/timbre_probe.py --out artifacts/timbre-probe-01.json --holdout
~~~

2026-12-14 在同一批本機音檔上，重建正常分頻的樣本與原輸出一致。分析每 6.5 ms 取一次中心點，用 40 ms 視窗估計基頻。表內分母是神經網絡分支有足夠能量及週期性的視窗數。兩個目標聲線分開計算。

| 輸入 | 三句原稿觸發次數 | 兩句額外稿觸發次數 |
| --- | ---: | ---: |
| 女轉女 | 10 / 844 | 8 / 852 |
| 女轉男 | 3 / 848 | 8 / 855 |
| 男轉女 | 1 / 823 | 0 / 902 |
| 男轉男 | 1 / 827 | 3 / 912 |

有週期的 6,863 個視窗中，34 個觸發額外混合，4 個達到最大幅度。這 34 個中心點都未能同時可靠估出兩路基頻，無法直接比較觸發當下的音高。觸發附近可比較的 103 對相鄰視窗，兩路均沒有量到六個半音或以上的突變。其餘有能量但未確定基頻的 2,905 個視窗中，331 個觸發。這些視窗可能包含擦音及過渡音。

現有資料不足以將機械感歸因於齒音分頻，也未排除短促失真。保留原有音路及聲線，優先聽跨角色的母音、尾音和語氣。換機能否改善音色，仍須用同一套句子分開比較模型和真人試聽結果。
