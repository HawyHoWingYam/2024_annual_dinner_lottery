# 把選中的 AI 全句放入獨立待核版本

`candidate` 只建立新的核音工作。先在[聲卡全句比較](expressive-comparison.md)或[自動對白比較](delivery-lab.md)聽過一輪，親自指定要替換的聲線、性格、情緒及用途。原工作、試音頁、舊核音進度、已啟用音庫及 Edge 備援均維持原狀。工具不會按照分數揀選，也不會核准、封裝、安裝或啟動場次。

**本機私隱**　完整候選會包含原工作已有的讀名、顯示原稿和工作表。只在受控本機的 `artifacts/` 使用。不要把工作、核音頁、筆記或錄音上傳、存入同步資料夾或分享。真正要換的公開句子和試音摘要在本機 Python 核對。Python 收到的選取資料只有比較批次編號、聲線、場景和配平後音檔的 SHA-256。

## 適用範圍

| 項目 | 要求 |
| --- | --- |
| 原工作 `--work` | 一個已有的完整節奏版角色工作，例如 `artifacts/hk-show-review-01/roles` 或 `roles-70`。需有 `jobs.json`、`takes/` 以及能核對所選原錄音的 `metrics.json`。純試音、公開預覽、舊版 Edge 備援、已封裝的音庫及另一份候選均不可作底稿 |
| 自動對白來源 `--automatic-comparison` | 只接受 `artifacts/delivery-lab-02`。由原始製作批次重建，核對全部十段、比較頁和選定的配平音檔。不能以 `demo-whole-v3` 或匯出影片作為來源 |
| 開獎來源 `--opening-comparison` | 本機的 `artifacts/opening-lab-NN`。只接受有完整合成紀錄的 [70 組開獎試音](opening-readings.md) |
| 聲卡來源 `--comparison` | 由 `expressive_compare.py --take` 產生的本機 `review.html` 和 `metrics.json`。只接受有製作紀錄的 `kind=whole`。自備 `--manifest`、原版與節奏版只可作比較 |
| 聲線 | 明亮女聲 `female_lively` 或男聲 `male_host`。不會推斷聲線或跨聲線移植 |
| 聲卡 | 倒數 `countdown`、祝賀 `congrats`、加碼 `bonus_hype`、上台合照 `claim_remind`、補抽提示 `void_redraw`。只替換同名公開聲卡，這五種選擇不會連帶改動自動主持 |
| 自動對白 | 開獎 `auto_open`、多人祝賀 `auto_multi`、單人祝賀 `auto_single`、補抽 `auto_redraw`、頒獎封面 `auto_cover`。使用現行固定公開發聲稿。一般自動對白只接受 `lively` × `excited`。獨立開獎比較則按已選聲線、性格及情緒逐項比對。不會把公開句子套入姓名、含獎名的發聲稿或臨時對白 |
| 配搭 | 必須明確選擇原工作已有的 `personality` 和 `emotion`。同一個配搭的同一聲卡只可指定一次，同一個錄音只可選用一次。一般聲卡和自動對白合計上限 24 項，可另選最多 70 項獨立開獎配搭。每批至少 1 項 |
| 輸出 | `--version` 用全新版本名，最多 64 個英數、連字號或底線字元，以英數開頭。`--out` 指向 `artifacts/` 直下或原工作同層的全新目錄，保留足夠空間存放完整副本。請用實體目錄和檔案，勿用連結 |

使用已裝好伺服器依賴的 Node.js 和[比較頁所需的本機混音 Python 環境](expressive-comparison.md)。預設的 `python` 請用已裝 `numpy`、`scipy`、`soundfile` 和 `pyloudnorm` 的 Python 3.12，亦可指定 `--python .\artifacts\voice-gpu-py312\Scripts\python.exe`。音訊處理共用 `offline_audio_utils.py`。無須載入合成模型、連線或開啟 Studio。

`voice_pack.js candidate` 只把比較中選定的錄音放入獨立待核工作。要整批製作角色聲庫（包括 `hk-qwen3-tts` 的 CC0 香港粵語自訂聲線），請按[GPU 離線批量製作](voice-production.md#gpu-離線批量製作)另用 `voice_pack.js prepare` 開新工作，再用 `render_voice_gpu.py` 合成，逐段核音後才封裝。

## 例子　替換明亮女聲的元氣開心倒數

在專案根目錄以 PowerShell 執行。先調整原工作、比較頁及版本標籤。若只想找出試聽時的版本 A、B、C，請用匯出筆記中該段的 `sha256` 對照比較頁的 `metrics.json`。每次開頁的字母次序可以不同。

```powershell
$work = "artifacts/hk-show-review-01/roles"
$compare = "artifacts/expressive-compare-01"
$selection = "artifacts/voice-picks-01.json"
$out = "artifacts/roles-whole-01"
$version = "roles-whole-01"
$python = "python"
$voice = "female_lively"
$scene = "countdown"
$label = "全句 42"

# 只把版本和排程摘要送到終端管道
$baseJson = node -e "const j=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')); console.log(JSON.stringify({version:j.version,planHash:j.planHash}))" "$work/jobs.json"
if ($LASTEXITCODE -ne 0) { throw "請檢查原工作位置" }
$base = $baseJson | ConvertFrom-Json
$round = Get-Content -LiteralPath "$compare/metrics.json" -Encoding UTF8 -Raw | ConvertFrom-Json
$group = @($round.groups | Where-Object { $_.voiceId -eq $voice -and $_.scene -eq $scene })
if ($group.Count -ne 1) { throw "比較頁缺少指定聲線或場景" }
$choice = @($group[0].versions | Where-Object { $_.kind -eq "whole" -and $_.label -ceq $label -and $_.jobSha256 })
if ($choice.Count -ne 1) { throw "請核對全句版本標籤與製作來源" }
$pick = @{
    voiceId = $voice
    personality = "lively"
    emotion = "happy"
    scene = $scene
    sha256 = $choice[0].sha256
}
@{
    schema = 1
    baseVersion = $base.version
    planHash = $base.planHash
    comparisonId = $round.id
    picks = @($pick)
} | ConvertTo-Json -Depth 6 | Out-File -FilePath $selection -Encoding utf8 -NoClobber -ErrorAction Stop
```

要為男、女聲選多條全句，可在輸出清單前建立多份同格式的 `$pick`，把 `picks` 改為 `@($pick1, $pick2)`。每項均填該段**配平後**的 `sha256`。請勿填 `sourceSha256`、`jobSha256`、種子或字母。每次調整請從原工作開始，用新檔名、新版本及完整的選擇清單。

```powershell
node server/scripts/voice_pack.js candidate --work $work --comparison $compare --selection $selection --version $version --out $out --python $python
if ($LASTEXITCODE -ne 0) { throw "未能完成候選工作，請先核對上方提示" }
```

成功會列出 `changed`、`pending` 和每項的 `selected`。例如原工作有 116 段，只換一段時會有 1 段變更，整批 116 段初始仍為待核。工具只核對指定工作快照，不會讀活動 CSV、快取或任何舊核准檔。命令不接受 `--data`、`--cache` 或 `--review`。

## 自動主持的共用對白

一份開獎錄音可以在多個獎項共用。先核實 `jobs.json` 裡所有相同 `takeId` 的用途都適合這個版本。例如選擇男聲的開獎問句時，`useCount` 填這個配搭共用的**實際位置數**。若只想換某個獎項，請保留原版。工具會檢查用途數目、稿件、聲線、性格、情緒及批次。任何一項不同都會停止。

下例假設已明確選擇男聲「開獎喇！邊位咁好彩呢？」。先設定上例的 `$work`。本機讀取工作表，終端只列出相符的共用位置數目。若有多個不同版本、沒有這個配搭或改了稿，請先核實來源。不要將工作表、清單或輸出貼到公開位置。

~~~powershell
$lab = "artifacts/delivery-lab-02"
$selection = "artifacts/my-open-pick-01.json"
$out = "artifacts/my-open-review-01"
$base = Get-Content -LiteralPath "$work/jobs.json" -Encoding UTF8 -Raw | ConvertFrom-Json
$review = Get-Content -LiteralPath "$lab/metrics.json" -Encoding UTF8 -Raw | ConvertFrom-Json
$rows = @($base.entries | Where-Object {
    $_.voiceId -eq 'male_host' -and $_.personality -eq 'lively' -and
    $_.emotion -eq 'excited' -and $_.category -eq 'lottery-open'
})
$group = @($review.groups | Where-Object { $_.voiceId -eq 'male_host' -and $_.scene -eq 'auto_open' })
if ($group.Count -ne 1 -or $rows.Count -lt 1 -or @($rows.takeId | Sort-Object -Unique).Count -ne 1) { throw '請先核實共用位置' }
$choice = @($group[0].versions | Where-Object { $_.kind -eq 'whole' -and $_.jobSha256 })
if ($choice.Count -ne 1) { throw '請核對批次' }
Write-Output "本次會替換 $($rows.Count) 個共用位置"
~~~

核實全部位置適用才執行下段。這裡使用 `schema=2` 和比較頁的 `pageSha256`。純自動選擇的 `comparisonId` 必須為 `null`。如果同時選用手動聲卡，改填聲卡比較頁的 `id`，在同一個 `picks` 陣列中加入上例的聲卡選擇，再於命令上加 `--comparison $compare`。純聲卡沿用 `schema=1`。

~~~powershell
$opening = @{
    voiceId = 'male_host'
    personality = 'lively'
    emotion = 'excited'
    scene = 'auto_open'
    sha256 = $choice[0].sha256
    useCount = $rows.Count
}
@{
    schema = 2
    baseVersion = $base.version
    planHash = $base.planHash
    comparisonId = $null
    automaticId = $review.pageSha256
    picks = @($opening)
} | ConvertTo-Json -Depth 6 | Out-File -FilePath $selection -Encoding utf8 -NoClobber -ErrorAction Stop
node server/scripts/voice_pack.js candidate --work $work --automatic-comparison $lab --selection $selection --version my-open-review-01 --out $out
if ($LASTEXITCODE -ne 0) { throw '請核對來源及用途' }
~~~

## 單獨使用開獎配搭

先在[粵語開獎頁](opening-readings.md)聽完整句。以下以男聲、沉穩、緊張示範。先核對顯示的用途。原本工作沒有這一組，就不可以替其他角色改聲。這一步只讀本機合成批次及工作資料。

~~~powershell
$work = 'artifacts/hk-show-review-01/roles-70'
$lab = 'artifacts/opening-lab-01'
$selection = 'artifacts/one-opening-choice-01.json'
$out = 'artifacts/one-opening-review-01'
$base = Get-Content -LiteralPath "$work/jobs.json" -Encoding UTF8 -Raw | ConvertFrom-Json
$study = Get-Content -LiteralPath "$lab/metrics.json" -Encoding UTF8 -Raw | ConvertFrom-Json
$role = { $_.voiceId -eq 'male_host' -and $_.personality -eq 'calm' -and $_.emotion -eq 'tense' }
$available = @($study.data.rows | Where-Object $role)
$rows = @($base.entries | Where-Object $role | Where-Object { $_.category -eq 'lottery-open' })
if ($available.Count -ne 1 -or $rows.Count -lt 1 -or @($rows.takeId | Sort-Object -Unique).Count -ne 1) { throw '請先核對開獎用途' }
$rows | Select-Object key, spokenText, voiceId, personality, emotion
~~~

確認每個位置都想試相同版本後才建立**待核**工作。

~~~powershell
@{
    schema = 3
    baseVersion = $base.version
    planHash = $base.planHash
    comparisonId = $null
    openingId = $study.pageSha256
    picks = @(@{
        from = 'opening'
        voiceId = $available[0].voiceId
        personality = $available[0].personality
        emotion = $available[0].emotion
        scene = 'auto_open'
        sha256 = $available[0].whole.sha256
        useCount = $rows.Count
    })
} | ConvertTo-Json -Depth 6 | Out-File -FilePath $selection -Encoding utf8 -NoClobber -ErrorAction Stop
node server/scripts/voice_pack.js candidate --work $work --opening-comparison $lab --selection $selection --version one-opening-review-01 --out $out
if ($LASTEXITCODE -ne 0) { throw '請核對開獎錄音、原稿、配搭及共用位置' }
~~~

同一工作可混合以上三種來源。包含任何獨立開獎錄音就用 `schema=3` 並填 `openingId`。只有 `from = 'opening'` 的項目來自這個批次，只能用 `auto_open`。另選其他自動對白時填 `automaticId` 並加 `--automatic-comparison`。另選手動聲卡時填 `comparisonId` 並加 `--comparison`。不能對同一個位置同時選兩份錄音，不能改讀名。舊版 `schema=1` 和 `schema=2` 仍可用。`python -B -X utf8 e2e/automatic_candidate.py --opening artifacts/opening-lab-01` 用臨時工作覆測三種來源混用。

## 覆核和退回

1. 開啟新工作內的 `review-scoped.html`，選取新目錄的 `takes`。核對版本、聲線、性格和情緒，按「只看這個角色」，聲卡分類選「預設句」。自動對白逐項檢查對應抽獎和頒獎用途。換檔項目必須重新完整試聽及確認使用位置。
2. 注意全句聲線與其他聲卡、穩定讀名及即場角色能否銜接。比較命令輸出的 `previousLufs` 與 `lufs`。比較頁為保留真峰值餘量可能整組調低音量，放回音庫時會原樣保留所聽版本。前一音量若為 `null` 代表沒有原量度紀錄。
3. 新 WAV 會保留原本的角色、`takeId` 和動作預設，按新時長產生**估算**時間軸。舊節拍版的實測時間軸不適用。請另外覆核嘴形、重音、動作和尾音。未替換項目的音訊及已有時間軸均原樣保留。
4. `coverage.json` 記錄工作快照的覆蓋和問題位置，換檔會列為 `replacement`。`jobs.json` 的 `candidate.replacements` 保存來源版本、全句引擎、種子、工作摘要、前後音檔摘要和量度結果。底稿 `model=edge-beats-1` 用於保持原有聲卡身份，個別替換的實際引擎見上述清單。原版 `metrics.json` 保留作比對。
5. 若要沿用以前由人手記錄的未改動項目，可在新頁主動匯入有用途指紋的進度。只有錄音、時間軸、身份和用途均吻合才可沿用。待核版本未影響現場，不合適可以直接回到原工作。要正式使用時，仍需按[核音、按當晚資料重新檢查、封裝、部署與回滾](voice-production.md)另行處理。

SHA-256 和本機製作紀錄可以發現意外換檔。它們無法證明身份、聲音授權、情緒是否到位或實際發音正確。只接收可信來源，正式使用前另核對權利與真人聽感。

## 隔離測試

```powershell
node --test --test-concurrency=1 server/voiceCandidate.test.js
python -B -X utf8 e2e/expressive_compare_test.py -k candidate -v
```

Node 測試使用暫存假工作和模擬的驗證結果，無須 Python 音訊依賴。Python 測試用臨時短音及隔離程式碼副本跑完整轉交，缺少相關套件時會標示略過。測試全程不會安裝音庫或代人核准。

本機另可在完成[二十句試演](automatic-host.md)後執行 `python -B -X utf8 e2e/automatic_candidate.py`。它只在臨時測試場次建立合成音、透過正式核對流程向兩個原始比較批次取回二十段、核對四個虛構名字和其餘未換檔項目。測試輸出須為零核准。
