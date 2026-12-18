# 飯糰粵語全句試演

可選 **十句版** 或 **六句版**。兩版都是全 AI 綵排，固定性格「元氣」和情緒「興奮」，男女聲分開演繹。六句版包括倒數、祝賀、加碼，十句版加入邀請上台合照及補抽。A、B 只標示來源，請逐句比較語氣、字調、動作和停頓。兩版都要重做或暫時無法選擇亦可保留。

如果想一併聽到自動開獎、單人及多人祝賀、補抽和頒獎開場，另有[二十句版](automatic-host.md)。使用 `-DemoAuto` 會載入 `demo-whole-v3`。讀名和 3A 備播沿用獨立版本。

## 十句版快速開始

以下啟動指令需要 `demo-whole-v2` 和 `demo-backup-v1`。用 Edge 或 Chromium 開啟 `artifacts/onigiri-whole-v2.html`，按「連續比較」逐句聽節奏版及全句版。可先看[新版示範影片](showcase.md)。要試實際後台及投影，在專案根目錄執行以下指令。預設鎖定咪及鏡頭，示範不使用變聲服務。

```powershell
node server/scripts/demo_whole.cjs --check --extra
.\start-show.ps1 -Rehearsal -DemoVoices -DemoWhole -DemoExtra -DemoBackup -NoVoice -CheckOnly
.\start-show.ps1 -Rehearsal -DemoVoices -DemoWhole -DemoExtra -DemoBackup -NoVoice
```

後台應顯示「全句試演 · 元氣＋興奮 · 倒數／祝賀／加碼／合照／補抽」及 `demo-whole-v2`。只有控制台顯示測試標記。在主投影按一下解鎖音訊，按 `Shift+5` 選手動聲卡，選「元氣」及「興奮」，再試以下兩張聲卡和下文的三張。要單獨比較語氣，可以到 `artifacts/expressive-compare-02/review.html` 聽同一把聲的自然節奏版、興奮節奏版及全句版。只有原來的三種場景另有舊版基準。

| 聲卡 | 按鍵 | 建議留心 |
| --- | --- | --- |
| 上台合照 `claim_remind` | Shift+F | 「領獎」後稍停，「影張靚相」帶笑，空手做邀請手勢 |
| 補抽提示 `void_redraw` | Shift+V | 開頭惋惜，轉到「機會」時抬頭打氣，清楚說出「準備補抽」 |

快捷鍵只播聲卡。作廢及開抽要另外操作。選擇其他情緒、照稿開獎、獎項專用對白、粵日歡迎、穩定讀名及 3A 備播，都保留原有錄音。兩套全句包互相獨立，核音標記均為 `synthetic-unreviewed`。不會將全句包或選擇檔匯入正式活動。

## 六句版

已有 `artifacts/onigiri-whole.html` 可直接試聽。要試控台和投影，按下文啟動隔離綵排。只有缺少成品時才需要建包。

### 離線聽 A/B

用 Edge 或 Chromium 在本機開啟 `artifacts/onigiri-whole.html`。先選一把聲和一張聲卡，保持音量不變。以下括號內是頁面控制項的識別碼。

| 操作 | 播放內容 |
| --- | --- |
| 聽 A（`#compare`） | 原節奏版 `demo-speech-v1` |
| 聽 B（`#play`） | AI 全句版 `demo-whole-v1` |
| 連續比較（`#pair`） | 同一把聲、同一段稿，先 A 後 B |
| 停止（`#stop` 或 `Esc`） | 停止頁面播放 |

聽完同一把聲的三句，再換另一把聲。先聽粵語的重音、停連和尾音，再看飯糰開口、收口和手勢是否配合。這個頁面會顯示版本。如要獨立盲聽，請用[盲聽評審](listening.md)。私人頁及音檔留在本機。

## 重音與動作

投影和離線試演使用同一套[時間分析](../product/src/lottery/cueBeats.cjs)。解碼後先量度每 20 毫秒的能量，找出自然停頓。倒數配合三、二、一的下沉及揭曉的抬頭，祝賀跟掌聲邀請揮手，加碼在呼喚觀眾時舉扇。動作不會改變音高、播放速度或抽獎結果。語句太短、分段不足或動作過近時保留原手勢。讀名、即時變聲、無角色及靜音路徑不套用這批動作。

在主投影測試 `e2e/whole.py` 中，以錄音重新找出重音位置，並核對實際角色動作。兩把聲合共十二個位置，各自偏差目標不超過 150 毫秒。這個數字衡量手勢和頭部的重拍。對嘴、送到會場喇叭的聲音與實體投影另行量度。聽過對白和動作後，再到[接咪對照](whole-handoff.md)比較預製聲與變聲。

### 啟動六句版隔離綵排

在抽獎專案根目錄開 PowerShell。以下用已備妥的全句包，保留飯糰，停用即時變聲服務。咪及鏡頭預設鎖定。每一步成功才做下一步。

```powershell
node server/scripts/demo_whole.cjs --check
.\start-show.ps1 -Rehearsal -DemoVoices -DemoWhole -NoVoice -CheckOnly
.\start-show.ps1 -Rehearsal -DemoVoices -DemoWhole -NoVoice
```

需要對照 **3A 粵語備播**，先用 `node server/scripts/demo_backup.cjs --check` 核對備播包，再在上面兩條 PowerShell 啟動指令都加 `-DemoBackup`。未加時 3A 只播測試音。詳見[示範備播](demo-speech.md)。

1. 等終端顯示 `ready`，按列出的 Admin 網址開管理台，按「開啟獨立投影」。在主投影空白位置按一下解鎖聲音，保持投影可見。
2. 後台應見「隔離綵排」及 **「全句試演 · 元氣＋興奮 · 倒數／祝賀／加碼」**。展開「咪高峰、鏡頭與演出監測」，核對角色音庫為 `demo-whole-v1`，確認主投影已連接、聲音已解鎖、音檔沒有缺漏。使用粵語備播時，另核對 `demo-backup-v1`。綵排標記只在後台顯示。
3. 在沒有進行中的抽獎或頒獎環節時，先按 `Shift+5` 選手動聲卡。設定聲線、性格「元氣」、情緒「興奮」。如果看見「待切換」，請等當前輪次或頒獎環節完成、主持交還及當句播完，核對目前聲線後才試。
4. 點一下後台空白處，讓焦點離開輸入框和選單。按下表每次播一句，待收口才按下一鍵。三句聽完換聲線，再核對性格及情緒。

| 聲卡 | 女聲 `female_lively` | 男聲 `male_host` | 留意 |
| --- | --- | --- | --- |
| 倒數 `countdown` | Shift+C | Shift+C | 問句後有沒有留位，三個數字是否清楚，最後兩字有沒有趕拍 |
| 祝賀 `congrats` | Shift+H | Shift+H | 恭喜與邀請鼓掌之間的停頓，尾音會否突然下墜 |
| 加碼 `bonus_hype` | Shift+A | Shift+A | 感嘆詞有沒有搶拍，後半句是否愈講愈急或像叫喊 |

這三張聲卡只播提示，不觸發抽獎。其他性格或情緒、獎品專屬開場及祝賀、補抽、頒獎讀名和 3A 備播均保留原有錄音。六段全句的口型時間軸為估算，請留意第一個字及句尾。

**要立即停聲時在主投影按 `Shift+X` 或用後台「急停」。** 投影本機立即切斷語音、變聲和音效，並靜音及暫停 `<video>`。後台指令須經伺服器送達。等候「投影已確認靜音」，並確認現場擴音無聲。按「恢復至待命」後仍會停聲，核對設定後才再按聲卡。離線試聽頁的 `Esc` 只控制該頁。綵排完畢，在啟動視窗輸入 `stop` 後按 Enter，等候 `stopped`。

## 啟動失敗或要重開

- `-DemoWhole` 必須同時有 `-Rehearsal` 和 `-DemoVoices`。正式場次拒絕此選項。隔離綵排不接受 `-DataDir`、`-CacheDir` 或 `-MirrorDir`，也不會上網補音。
- 要接續上次綵排，沿用相同的示範及備播旗標，另加 `-RehearsalDir` 和上次 `ready` 列出的 `rehearsalDir`。啟動器會核對場次的 `demo-voices` 標記、角色庫版本及索引摘要。切換原節奏版、全句版或 3A 來源時，省略 `-RehearsalDir` 開新場。不要改寫標記或把兩套角色庫混在同一場。
- 缺檔、版本不符或後台沒顯示全句標記時，先停止試演。核對 `--check` 和[啟動器設定](start-show.md)。啟動器會解析 `-DistDir`、`-RehearsalDir` 等本機路徑，拒絕空值及內嵌雙引號，去掉末端的 `\` 或 `/`，保留磁碟機根目錄的反斜線。若指定了舊 `-DistDir`，請用支援全句標記的前端版本。要單獨聽原節奏版，可另開 `.\start-show.ps1 -Rehearsal -DemoVoices -NoVoice`。

## 製作六句版

如已有 `artifacts/demo-whole-v1/`，直接用 `--check`。建包指令會拒絕覆蓋現有版本。製作時需要[原節奏示範庫](demo-speech.md) `artifacts/demo-speech-v1/`、[全句比較頁](expressive-comparison.md) `artifacts/expressive-compare-01/` 以及本機 Python 3.12 混音環境。只接受同一批次有製作紀錄的 `kind=whole`。按比較頁實際試聽選擇，保留 `review.html` 和 `metrics.json`。

選擇檔固定為 `artifacts/voice-picks-01.json`，最小格式如下。每段用配平後的 `sha256`，不要填試聽字母、種子、`sourceSha256` 或 `jobSha256`。

| 欄位 | 內容 |
| --- | --- |
| `schema` | 整數 `1` |
| `comparisonId` | 同一份 `metrics.json` 的 `id`，64 個小寫十六進制字元 |
| `picks` | 恰好六個物件，兩把聲各有上述三個場景，各配搭只準出現一次 |
| 每項 `voiceId`、`scene` | `female_lively` 或 `male_host`，配 `countdown`、`congrats` 或 `bonus_hype` |
| 每項 `personality`、`emotion` | 固定填 `lively` 和 `excited` |
| 每項 `sha256` | 該組所選版本的 64 位小寫十六進制摘要，六個摘要須互不相同 |

如未有選擇檔，可用下列 PowerShell 逐項輸入試聽後選定的版本標籤。指令只列出相應聲線及聲卡的全句選項，不會代選或覆寫舊檔。

```powershell
$round = Get-Content -LiteralPath "artifacts/expressive-compare-01/metrics.json" -Encoding UTF8 -Raw | ConvertFrom-Json
$picks = foreach ($voice in "female_lively", "male_host") {
    foreach ($scene in "countdown", "congrats", "bonus_hype") {
        $group = @($round.groups | Where-Object { $_.voiceId -eq $voice -and $_.scene -eq $scene })
        if ($group.Count -ne 1) { throw "請核對比較頁的 $voice / $scene" }
        $clips = @($group[0].versions | Where-Object { $_.kind -eq "whole" -and $_.jobSha256 })
        if (-not $clips.Count) { throw "未有可選全句，請核對製作紀錄" }
        $clips | Select-Object label, sha256 | Format-Table -AutoSize | Out-Host
        $label = Read-Host "$voice / $scene 已選版本標籤"
        $chosen = @($clips | Where-Object { $_.label -ceq $label })
        if ($chosen.Count -ne 1) { throw "請核對版本標籤" }
        [ordered]@{
            voiceId = $voice
            scene = $scene
            personality = "lively"
            emotion = "excited"
            sha256 = $chosen[0].sha256
        }
    }
}
if ($picks.Count -ne 6) { throw "請先選齊六段" }
[ordered]@{
    schema = 1
    comparisonId = $round.id
    picks = @($picks)
} | ConvertTo-Json -Depth 6 | Out-File -FilePath "artifacts/voice-picks-01.json" -Encoding utf8 -NoClobber -ErrorAction Stop
```

```powershell
node server/scripts/demo_whole.cjs build --comparison artifacts/expressive-compare-01 --selection artifacts/voice-picks-01.json
node server/scripts/demo_whole.cjs --check
```

核對輸出中的 `version` 為 `demo-whole-v1`、`synthetic` 為 `true`、`channel` 為 `roles`，以及 `comparisonId` 與選擇檔相符。預期有 70 組配搭、1,580 個播報位置、802 個音檔和 6 項替換。只有六段入選，全包檢查仍會核對其餘錄音及摘要。`--check` 可直接檢查已建好的獨立包，毋須重新合成。

## 製作十句版

請先試聽及選好同一批次的十句，按[比較頁指引](expressive-comparison.md)保留選定演繹的製作紀錄。十句版使用 `artifacts/expressive-compare-02` 和 `artifacts/voice-picks-02.json`。可沿用上文六句版的選擇格式，改用 `02` 的比較批次及輸出檔，迴圈加上 `claim_remind` 和 `void_redraw`，相應數量檢查改為十項。兩句新增演繹須使用該聲線已選的原三句中無參考聲音的一段作音色根據。如果更換原始角色，必須重新核對所有引用，不可更改選擇檔冒充另一把聲。

```powershell
node server/scripts/demo_whole.cjs build --extra --comparison artifacts/expressive-compare-02 --selection artifacts/voice-picks-02.json
node server/scripts/demo_whole.cjs --check --extra
node ../langcore-live2d-studio/scripts/build-stage-rehearsal.mjs server/avatarBridge.js onigiri-whole-v2.html whole --extra
python -B -X utf8 e2e/whole_preview.py --extra --page artifacts/onigiri-whole-v2.html --out artifacts/whole-preview-v2-01
python -B -X utf8 e2e/whole.py --extra --dist artifacts/e2e-static --out artifacts/whole-extended-01
```

十句版仍有 70 組配搭、802 個 WAV 和 1,580 個用途，當中只有 10 個用途換成入選的全句。測試目標是 A/B 合共 20 次正常播放，主投影 10 句加 3 個對照，16 次動作重拍偏差各在 150 毫秒內。投影覆測須保留 `artifacts/voice-picks-02.json` 和 `demo-backup-v1`。另在元氣及興奮設定下驗證讀名時沒有星星眼和誇張眉部動作。

補抽先問得獎同事是否在場，再把機會交給下一位。程式按該段音訊的主要停頓，在前段收斂笑意和眉眼，保留一滴汗，第二句開始收起汗珠並還原所選情緒。偵測不到分句就沿用原動作。只在已識別的補抽聲卡生效，途中手動指定的表情或道具優先，讀名和接咪不受影響。十句版實投覆測從 WebGL 取得每幀，對照實播 WAV 量度前後表情和汗珠。這些動作不會觸發真正補抽。

## 六句版私人頁及軟件覆測

六句版和十句版的 `e2e/whole.py` 都用 Playwright，啟動 Studio 及隔離場次，不啟動變聲。接咪聲線另用[六句版 LLVC 對照](whole-handoff.md)，同一段逐塊延續狀態。使用支援 `whole` 的配套 Studio，備齊原節奏及全句示範庫。以下指令在抽獎專案根目錄執行。已有私人頁可跳過重建。瀏覽器覆測需要本機 Playwright、相配的瀏覽器及未使用的輸出目錄。投影覆測另需已建置的 `artifacts/e2e-static/`、原選擇檔及 `demo-backup-v1`。

```powershell
node --test server/demoWhole.test.js
node ../langcore-live2d-studio/scripts/build-stage-rehearsal.mjs server/avatarBridge.js onigiri-whole.html whole
python -B -X utf8 e2e/whole_preview.py --page artifacts/onigiri-whole.html --out artifacts/whole-preview-01
python -B -X utf8 e2e/whole.py --dist artifacts/e2e-static --out artifacts/whole-01
```

私人頁覆測的報告在 `artifacts/whole-preview-01/result.json`。投影覆測會核對六段全句，另抽查其他配搭、虛構讀名及 3A 備播各一次，報告在 `artifacts/whole-01/summary.json`。軟件可核對實際解碼的音檔、音量及角色渲染，粵語是否自然仍需人耳覆聽。

**試演包只供隔離綵排，沒有正式核音效力。** `synthetic-unreviewed` 表示這批合成示範仍未核准。要用於正式場次，請另建[待核候選版本](voice-candidate.md)，依[正式音庫流程](voice-production.md)逐項覆聽、核准及匯入。不要把試演包複製到正式快取。
