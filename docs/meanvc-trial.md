# 角色音色轉換的本機試驗

這條路徑只用作離線對照。`start-show.ps1` 不會載入 MeanVC2。即時主持繼續用[本機 LLVC](live-voice-blocks.md)。這個試驗的目的是找出同一個全 AI 角色的預製音色，能否用於連續變聲，而不用事先錄製真人樣本。

## 試聽內容

- 以[整句試音](expressive-pilot.md)產生兩條不同聲線、各 2 至 12 秒的未指定參考聲音樣本。首次編碼只接受指定工具生成、有完整紀錄及相同聲線代號的原始檔。
- 從本機六句公開測試稿中選取輸入，按 SHA-256 確認來源。每條輸入分別轉成女、男兩個目標音色，輸出 WAV、統計及模型版本。音檔不會存入演出聲庫。
- 每 40 毫秒接收 640 個單聲道樣本，輸入輸出均為 16 kHz。測試使用兩條相差 40 毫秒的內容編碼歷史，按次序接續音色及聲碼器狀態，並在輸出交界做短交疊。`--single-lane` 可另外量度減少內容編碼次數後的速度和起音差異。
- 沒有現場咪、真人即興、觀眾評分或 PA。不能由這裡確認兩條演出路徑聽起來像同一人。

## 來源及準備

參閱 [ASLP-lab 的模型介紹](https://huggingface.co/ASLP-lab/MeanVC2)、[原作者實作](https://github.com/ASLP-lab/MeanVC2)及 [ONNX 移植的指定版本](https://huggingface.co/moonbox-dev/MeanVC2-ONNX/tree/efb0d9bcca3c96511e7a120d2f0f10d73d479610)。本機工具不會下載或重新發佈模型。試用前逐項核對來源條款、署名及衍生使用要求，包括獨立的說話人編碼器。保留原授權及說明檔。

在 `artifacts/meanvc2-pilot/` 準備 `content_80ms.onnx`、`speaker.onnx`、`dit_40ms.onnx`、`vocoder.onnx`。檔案大小及 SHA-256 以 [meanvc_engine.py 的 PINS](../server/scripts/meanvc_engine.py) 為準。使用已安裝 NumPy、SoundFile 及 ONNX Runtime CPU 的 Python 3.11 環境。開始前先關閉本機演出及其他高負載程式。

~~~powershell
$python = "artifacts/mc-onnx/Scripts/python.exe"
$tool = "server/scripts/meanvc_trial.py"
& $python -B -X utf8 -m unittest discover -s server/scripts -p 'test_meanvc*.py'
& $python -B -X utf8 $tool --female artifacts/expressive-pilot/FEMALE_TAKE --male artifacts/expressive-pilot/MALE_TAKE --scene countdown --out artifacts/mc-two-01
& $python -B -X utf8 $tool --prepared artifacts/mc-two-01 --scene countdown --steps 1 --threads 3 --out artifacts/mc-two-02
~~~

用實際試音資料夾名稱替換 `FEMALE_TAKE`、`MALE_TAKE`。每次輸出目錄要換新名稱。省略 `--scene` 會跑完整三種場景。原始聲音、音色向量及報告均留在本機。`--prepared` 會核對兩個向量及設定檔，毋須再跑說話人編碼器。只可使用自己由前一步產生的資料。

## Intel 綵排機結果

2026-12-14，在 i7-1355U、16 GB 以兩種合成輸入、兩種合成目標聲線測試倒數。下表範圍涵蓋四種配對，每組量度 135 或 148 段。起音以能量包絡估算，與每段實際耗時分開計算。

| 運算設定 | 每 40 ms 平均處理時間 | 分段 P95 | 處理時間 ÷ 輸入時長 |
| --- | --- | --- | --- |
| 1 執行緒，2 步 | 103.7–105.5 ms | 129.1–149.5 ms | 2.59–2.64 |
| 3 執行緒，1 步 | 59.7–69.0 ms | 72.2–96.7 ms | 1.49–1.72 |

在較快一組，處理一秒聲音仍需超過一秒。連續對話會逐步積壓，即使音檔本身聽得到也不適合在這部機上即時主持。`trial.json` 的 `onsetDeltaMs` 只反映已產生音訊相對原波形的起音位移。實際咪到喇叭還要計入取樣、推理排程、輸出緩衝和音響設備，詳見[雙軌量度方式](pa-latency.md)。
