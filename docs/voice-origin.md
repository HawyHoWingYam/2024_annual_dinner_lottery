# 本機 AI 整句錄音嘅來源核對

用[整句製作流程](voice-production.md#本機-ai-原創聲線與長稿)嘅 `render_voice.py` 時，新工作會記低每把聲用過嘅參考錄音，以及每段原始 WAV 對應嘅發聲稿、聲線、性格同情緒。續做、開核音頁同封裝前都會核對。**來源吻合只代表檔案對得上製作紀錄，仍要逐段聽過、確認用途及人手核准。**

## 先用虛構資料檢查

喺專案根目錄開 PowerShell，揀一個全新工作名稱。頭兩個指令只準備虛構工作同檢查稿件，唔會載入模型。

~~~powershell
$work = "artifacts/voice-origin-demo-01"
node server/scripts/voice_pack.js prepare --fixture --model local-voice-r1 --version origin-demo-01 --out $work --voices female_lively,male_host --personalities lively,warm --emotions neutral,happy
python -B -X utf8 server/scripts/render_voice.py --work $work --dry-run
~~~

如已備妥相容嘅本機 Python API、依賴及模型，先將 `$model` 改為現有模型資料夾，再用相同設定分批製作。`--limit 3` 只會製作下一批尚未完成嘅三段，已完成嘅會先核對再略過。

~~~powershell
$model = "本機已有的模型資料夾"
$options = @("--work",$work,"--model-dir",$model,"--seed","42")
python -B -X utf8 server/scripts/render_voice.py @options --anchors-only
python -B -X utf8 server/scripts/render_voice.py @options --limit 3
node server/scripts/voice_pack.js coverage --work $work
python -B -X utf8 server/scripts/render_voice.py @options
node server/scripts/voice_pack.js review --work $work --out "$work/review.html"
~~~

要分開合成語言並量度時間，首次製作參考聲線前就將 `--split-languages` 加入 `$options`。後續保持同一設定。用 `@options --dry-run` 可以連模型配置、種子及語言模式一齊核對，唔會載入模型。只用 `--work $work --dry-run` 就核對工作、來源、已有錄音及欠缺數量。

正式工作請另建新目錄，依[核音及封裝說明](voice-production.md)指定當次資料。虛構工作唔可當正式聲庫。唔好將舊工作、示範包或其他批次嘅 WAV 搬入整句渲染目錄。

## 要保留嘅檔案

| 本機工作檔案 | 用途 |
| --- | --- |
| `jobs.json`、`render.json` | 原工作快照及按 `takeId` 去重嘅發聲稿。讀音修正沿用原有規則，同聲線嘅共用讀名只需製作一份。 |
| `render-origin.json` | 新工作識別碼、工作及發聲稿摘要。首次製作參考聲線後再鎖定 `--seed`、分語言模式、模型 `config.json` 同每把參考聲線嘅 SHA-256。 |
| `anchors/<voiceId>.wav` | 每把聲嘅原參考。換檔或將兩把聲互調會被攔截。 |
| `takes/<takeId>.wav`、可選 `takes/<takeId>.segments.json` | 原始 WAV 及時間軸。換稿、換音、換時間軸都要重新核對。 |
| `render-receipts/<takeId>.json` | 該批、聲線、性格、情緒、發聲稿與演繹指示摘要、參考聲線與原始 WAV 摘要。無評分或批准資料。 |

整個工作目錄只留喺受控本機，唔好上傳或公開。需留存時連上述資料夾一齊複製。正式封裝仍然只輸出原有演出清單及核准音檔，唔會將製作參考錄音、路徑或來源檔加到現場套件。正常播放及輪詢唔會讀取製作紀錄。

## 有偏差點處理

- `coverage` 顯示 `origin-missing` 或 `origin-mismatch` 時，按 `takeId` 核對同一批嘅紀錄，`positions` 對應工作表位置。`wrong-voice` 指錄音與已知聲線不符，`wrong-take` 指原始 WAV 摘要不符。缺失或互換嘅錄音不可直接核准。
- 若中斷後剩下無紀錄嘅 WAV，先保留完整工作副本。可將**該編號**嘅 WAV、時間軸同紀錄一併移至獨立私人目錄，再用相同設定續做。未確認係邊一批、整份來源檔損壞或參考錄音不符時，請還原同一份完整備份或另建新版本。唔好手改摘要。
- 已開始用整句工具製作嘅工作唔接受零散替換或其他來源 MP3。想自行錄製或混用外部錄音，請用另一份新工作，唔啟動整句工具，按原有手工錄音流程核對來源及用途。舊工作仍可核音及封裝，缺乏來源紀錄嘅舊稿需另開新版先可以用新工具渲染。Edge、節拍版、已選整句候選及備援維持原有流程。
- 摘要用嚟防止意外調換，唔係簽名，無法鑑定聲音身份、授權或台詞實際讀法。工具會核對模型配置，唔會逐次讀晒所有權重。更換權重、模型版本、參考聲線、種子或處理設定，請另用新 `--model` 修訂編號同新工作目錄。

## 隔離測試

以下測試只用臨時虛構資料。Python 標準庫測試毋須安裝模型，Node 測試可獨立執行。若同時有製作 CLI 及 Node，相同 Python 指令亦可用環境變數 `ONIGIRI_RENDER_BRIDGE_TEST=1` 加跑跨語言驗證。

~~~powershell
python -B -X utf8 server/scripts/test_render_voice.py -v
node --test --test-name-pattern="^direct renderer" server/voiceProduction.test.js
~~~
