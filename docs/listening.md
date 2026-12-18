# 飯糰聆聽室

這是一場供五位熟悉香港粵語的聽眾分開完成的本機盲聽。主持人只派發聽眾頁，收齊五份獨立紀錄才查看結果。初次建立的頁面沒有任何評分。

要比較真正主持人接咪後的角色聲線，請用[私人試咪及五席交接盲聽](host-audition.md)。該輪的八段錄音、席位及答案另行保管，不與這裏的合成測試混用。

## 主持人快速開始

先選一批試音。要評估最新六句 AI 全句，請用**整句版**。若未見頁面，先按下文「製作和重算」建立該批。兩批各有獨立輪次及席位，請分開保存紀錄。

| 批次 | 主持人開啟的頁面 | 第一輪對照 | 第二輪對照 |
| --- | --- | --- | --- |
| 整句版 | `artifacts/listening-whole/index.html` | 原版與 VoxCPM2 全句 | 全句預製與同聲輸入的 LLVC 416 變聲 |
| 節奏版 | `artifacts/listening-panel/index.html` | 原版與分段節奏版 | 早期 AI 試音與對應的離線變聲 |

頁頂的八個字元是輪次識別碼。用 Edge 或 Chrome 直接打開本機頁面，毋須啟動伺服器、變聲服務、鏡頭或咪高峰。同一輪只使用該目錄內的以下檔案。

| 檔案 | 用途 |
| --- | --- |
| `listen-1.html` 至 `listen-5.html` | 一人一份，每份內含兩輪共 24 段錄音，可獨立離線開啟。 |
| `index.html` | 主持人匯入紀錄、移除誤選檔案、查看結果及下載彙總。 |
| `panel.json` | 本輪對應表，供命令列匯總及事後核對。只由主持人保管。 |

1. 邀請五位不同聽眾，用同一套耳機和相近音量，逐一獨立完成。只給每人一份不同的 `listen-數字.html`。同一部電腦輪流使用時，請先關閉上一位的頁面，勿顯示他人的下載紀錄。
2. 聽眾每次開頁，題次和每對 A、B 位置都會重新打亂。請勿事先展示本說明的評分表、主持人頁或版本對應表。試聽期間不討論答案。
3. 每人完成後下載一份 `listening-輪次-席號.json`。主持人在 `index.html` 按「匯入本機紀錄」，可一次選取五份，亦可在同一頁分次加入。頁面只在記憶體內計算，關閉後可從原始 JSON 再次匯入。
4. 五席均有效才會開放結果。按「下載結果與五份原始紀錄」，保留 `results-輪次.json`、`panel.json` 和本輪試聽頁。結果包含原始匿名決定，請存放在受控本機目錄。

**遇到重複或衝突時**，同一份紀錄重複匯入只計一次。同一席有不同紀錄、不同席共用同一場次識別碼，會標示衝突。與本輪不符、未完整播放、未確認本人作答或附加身份欄位的檔案會被拒絕。先核實哪份是該聽眾親自完成的紀錄，再按「移除」排除誤選檔案。不要挑選分數較高的一份。若有疑問，請由該席重新獨立完成一次。

每份紀錄只會保存匿名席位、隨機場次識別碼、播放次數、錄音摘要及聽眾決定。請勿在備註填寫姓名、地址、部門或聯絡資料。頁面不會上載內容或依賴瀏覽器儲存。席位和檔案核對只用來減少誤計，不能證明五份紀錄由五個不同的人提交。主持人仍需親自確認參與者人數。

## 可向聽眾讀出的指引

> 請喺安靜環境，用你覺得舒服嘅音量聽晒兩輪。每輪六對，可以重播。請按自己感覺判斷，唔使估製作方法。備註唔需要寫任何個人資料。

- **第一輪**每段播畢後，按 1 至 5 分評自然度、感情表達及咬字清晰度，5 分最好。再選你聽到的情緒、尾音、停頓及粵語字音。若聽到讀錯，請寫低哪個字或聽到哪種讀法。可另記下覺得生硬、太趕或自然的地方。兩段都播畢才選偏好，也可選相若或兩段都不適合。
- **第二輪**只判斷兩段似不似同一角色，分不清楚可以選「分唔到」。進入第二輪後，第一輪答案會鎖定。兩輪都不會展示答案。
- 中途停止或換播另一段不算聽完。完成兩輪後確認親自作答，按「匯出匿名紀錄」，確認檔案已下載才關閉頁面。未匯出前重新整理或關頁會失去進度。

## 主持人評分準則

以下對應在聽眾作答前固定，請勿在試聽前向聽眾披露。

| 句子 | 預期情緒 | 每組判定 |
| --- | --- | --- |
| 倒數 | 期待 | 每把聲獨立判定 |
| 祝賀 | 開心 | 每把聲獨立判定 |
| 加碼 | 驚喜 | 每把聲獨立判定 |

**A06 要求六組逐一達標。** 每組都須有最少四名聽眾同時較喜歡新版，又辨中新版的預期情緒，而且五人給新版的自然度中位數至少 4 分。兩個分項各有四票，如果只有三人同時符合，該組仍需覆聽。「相若」和「兩段都唔適合」都不計入偏好新版。匯總分開列出新版偏好票、情緒辨識票、同時符合票、原版及新版自然度與感情中位數。

感情和咬字中位數、尾音、停頓與文字記錄供覆聽。它們沒有額外的分數門檻。即使一組達標，若有錯讀或截尾，也要逐處核對再決定怎樣修正。評分不會啟用或核准正式音庫。

**A07 只作離線參考。** 第二輪比較 AI 預製原句與把同一段 AI 錄音送入本機變聲模型所得的結果，兩種次序皆有可能。六對都是相同來源，沒有不同真人的對照組。結果只列「同一角色」、「兩個角色」及「不確定」票數。尚未驗證真人主持、場地收音、現場延遲或觀眾對即場聲線的接受程度。

## 製作和重算

比較後要換入選定錄音，見[獨立待核版本](voice-candidate.md)。按[GPU 離線批量製作](voice-production.md#gpu-離線批量製作)製作的聲庫（包括 CC0 香港粵語 `hk-qwen3-tts`）請用 `voice_pack.js review` 逐段核音，另安排真人盲聽。盲聽票不會自動核准聲庫。

以下命令在專案根目錄的 PowerShell 執行。準備 Node.js 22+ 和 Python 3.12，按[Blackwell 雙環境與離線準備](voice-production.md#blackwell-雙環境與離線準備)把製作環境 `artifacts\voice-gpu-py312` 與即場變聲的 `artifacts\mc-onnx` 分開。請用已備有 NumPy、SciPy、SoundFile 和 pyloudnorm 的製作環境。本機如已備有 `artifacts/voice-tools` 會直接使用。每段輸出都會重新量度，要求約 −23 LUFS（容差 0.1 LU）及四倍取樣估算真峰值低於 −1 dB。試聽不含演出名單或私人錄音。每組命令首次建立只跑第一行，另開輪次才用第二行。現有輪次不會被覆寫。

### 整句版

~~~powershell
node server/scripts/listening.cjs build --whole --out artifacts/listening-whole
node server/scripts/listening.cjs build --whole --out artifacts/listening-whole/round-02
~~~

`--whole` 預設輸出到 `artifacts/listening-whole/`。主持人可在該輪 `panel.json` 查到 `source` 為 `whole-handoff-02`。聽眾頁不含來源標籤。製作只用已核對的固定批次，本機須保留以下資料。

- `artifacts/voice-pilot-v1/matched/` 的六段原版 WAV。
- [接咪對照](whole-handoff.md)的 `artifacts/whole-handoff-02/metrics.json`、`stage48/` 六段全句及 `wet16/` 六段同聲輸入轉同一角色的 WAV。

工具會核對合成批次、原稿、聲線、模型、六句原始全句的來源摘要及上述十八個 WAV 的 SHA-256。稿件、檔案或批次不符時會停止。請保留該批原件，勿把其他輪次改名放入。

第一輪將全句轉至 24 kHz，與同稿原版比較。第二輪把同一全句依舞台收音流程每三個樣本取平均至 16 kHz，與對應的 16 kHz 變聲直出比較。各段只按整段響度配平，不套用角色補償或舞台壓縮。要評估接手的實際音量落差，請另用接咪對照頁。這批也不能代替真人收音驗證。

### 節奏版

保留原有製作方法。只讀取 `artifacts/voice-pilot-v1/` 的六組固定公開試音和 `artifacts/vc-audition-02/` 的六段變聲輸出，先核對輸入與輸出的 SHA-256。第一輪沿用原有 24 kHz 配平檔，角色對照採用 16 kHz 配平。

```powershell
node server/scripts/listening.cjs build
node server/scripts/listening.cjs build --out artifacts/listening-panel/round-02
```

### 重算指定輪次

如已收齊五份 JSON，也可不用主持人頁，直接以命令列重算。同一輪的五份紀錄放在該輪的 `received/` 目錄，另選新的輸出檔。下例使用整句版，節奏版請改用 `artifacts/listening-panel`。其他輪次請指定實際含有 `panel.json` 的目錄。若有缺席、衝突或格式錯誤，程式不會寫出正式匯總。

```powershell
$panel = "artifacts/listening-whole"
$files = @(Get-ChildItem -LiteralPath "$panel/received" -File -Filter "listening-*.json" | Select-Object -ExpandProperty FullName)
node server/scripts/listening.cjs report --panel $panel --out "$panel/results-01.json" @files
```

舊版 `pilot-ratings.json` 與 `vc-ratings.json` 沒有本輪席位及完整題目，請獨立保留，不可混用。

## 離線測試

```powershell
node --test --test-concurrency=1 server/listening.test.js
python -B -X utf8 e2e/listening_whole_test.py
python -B -X utf8 e2e/listening_test.py
```

第一行以記憶體內的測試資料檢查計分、分批及拒絕條件，毋須 Python。第二行只用 Python 標準庫及虛構資料，檢查整句來源、題目及聲線配對。第三行需要現有 Playwright 環境，以靜音瀏覽器測試播放、匯出及五席匯入。所有自動測試票都有 `testOnly: true` 標記，瀏覽器測試只在臨時目錄建立合成音、測試頁和測試紀錄，結束後清除。正式頁面拒絕所有測試票。
